import express from 'express';
import cors from 'cors';
import pg from 'pg';
import crypto from 'crypto';

const { Pool } = pg;
const app = express();

app.use(cors());
app.use(express.json());

const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://postgres:password@localhost:5432/mwasalat',
});

// فحص جاهزية السيرفر
app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'mwasalat-api' });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Database connection failed' });
  }
});

// 1) إنشاء مشوار داخل المدينة
app.post('/api/rides/city', async (req, res) => {
  const {
    rider_id,
    booked_for_name = null,
    pickup_address,
    dropoff_address,
    car_type = 'economy',
    payment_method = 'cash',
  } = req.body;

  if (!rider_id || !pickup_address || !dropoff_address) {
    return res.status(400).json({ error: 'بيانات المشوار غير مكتملة' });
  }

  // تسعير مبدئي قابل للنقل لجدول إعدادات لاحقاً
  const basePrices = { economy: 2500, family: 4000 };
  const estimatedPrice = basePrices[car_type] ?? 2500;

  try {
    const result = await pool.query(
      `INSERT INTO city_rides
        (rider_id, booked_for_name, pickup_address, dropoff_address, car_type, payment_method, estimated_price)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [rider_id, booked_for_name, pickup_address, dropoff_address, car_type, payment_method, estimatedPrice]
    );

    res.status(201).json({ ride: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر إنشاء المشوار' });
  }
});

// 2) البحث عن رحلات السفر بين الولايات
app.get('/api/trips/intercity', async (req, res) => {
  const { from_state, to_state, date } = req.query;

  const conditions = ["status = 'scheduled'", 'available_seats > 0'];
  const params = [];

  if (from_state) {
    params.push(from_state);
    conditions.push(`from_state = $${params.length}`);
  }
  if (to_state) {
    params.push(to_state);
    conditions.push(`to_state = $${params.length}`);
  }
  if (date) {
    params.push(date);
    conditions.push(`DATE(departure_at) = $${params.length}`);
  }

  try {
    const query = `
      SELECT t.*, u.full_name AS driver_name, d.car_type, d.plate_number
      FROM intercity_trips t
      JOIN drivers d ON d.id = t.driver_id
      JOIN users u ON u.id = d.user_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY departure_at ASC
    `;
    const result = await pool.query(query, params);
    res.json({ trips: result.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر جلب الرحلات' });
  }
});

// 3) حجز مقاعد في رحلة بين الولايات (مع قفل صف لمنع تضارب الحجز)
app.post('/api/trips/intercity/:tripId/book', async (req, res) => {
  const tripId = Number(req.params.tripId);
  const { rider_id, seats_booked } = req.body;

  if (!Number.isInteger(tripId) || !rider_id || !Number.isInteger(seats_booked) || seats_booked <= 0) {
    return res.status(400).json({ error: 'بيانات الحجز غير صحيحة' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const tripRes = await client.query(
      'SELECT * FROM intercity_trips WHERE id = $1 FOR UPDATE',
      [tripId]
    );

    if (tripRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'الرحلة غير موجودة' });
    }

    const trip = tripRes.rows[0];
    if (trip.status !== 'scheduled') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'الرحلة غير متاحة للحجز' });
    }

    if (trip.available_seats < seats_booked) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'عدد المقاعد المتبقية غير كافٍ' });
    }

    const totalPrice = Number(trip.seat_price) * seats_booked;
    const ticketCode = `MW-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    await client.query(
      'UPDATE intercity_trips SET available_seats = available_seats - $1 WHERE id = $2',
      [seats_booked, tripId]
    );

    const bookingRes = await client.query(
      `INSERT INTO intercity_bookings
        (trip_id, rider_id, seats_booked, total_price, ticket_code)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [tripId, rider_id, seats_booked, totalPrice, ticketCode]
    );

    await client.query('COMMIT');
    res.status(201).json({ booking: bookingRes.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'فشل إتمام الحجز' });
  } finally {
    client.release();
  }
});

// 4) تحديث موقع السائق (نقطة بداية للتتبع المباشر)
app.post('/api/drivers/:driverId/location', async (req, res) => {
  const driverId = Number(req.params.driverId);
  const { lat, lng } = req.body;

  if (typeof lat !== 'number' || typeof lng !== 'number') {
    return res.status(400).json({ error: 'الإحداثيات مطلوبة' });
  }

  try {
    const result = await pool.query(
      `UPDATE drivers
       SET current_lat = $1, current_lng = $2
       WHERE id = $3
       RETURNING id, current_lat, current_lng`,
      [lat, lng, driverId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'السائق غير موجود' });
    }
    res.json({ location: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تحديث الموقع' });
  }
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`Mwasalat API running on port ${PORT}`);
});