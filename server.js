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

// تخزين مبدئي لكلمة سر المدير في الذاكرة/البيئة (يُستبدل بجدول admins في الإنتاج)
let adminPinHash = hashPin(process.env.ADMIN_PIN || '1234');

function hashPin(pin) {
  const salt = crypto.randomBytes(8).toString('hex');
  const derived = crypto.scryptSync(pin, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPin(pin, stored) {
  const [salt, key] = stored.split(':');
  if (!salt || !key) return false;
  const keyBuf = Buffer.from(key, 'hex');
  const derivedBuf = crypto.scryptSync(pin, salt, 32);
  return keyBuf.length === derivedBuf.length && crypto.timingSafeEqual(keyBuf, derivedBuf);
}

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'mwasalat-api' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, error: 'Database connection failed' });
  }
});

// تسجيل حساب جديد
app.post('/api/auth/register', async (req, res) => {
  const { full_name, phone, password } = req.body;
  if (!full_name || !phone || !password || String(password).length < 4) {
    return res.status(400).json({ error: 'بيانات التسجيل غير مكتملة' });
  }

  try {
    const passwordHash = hashPin(String(password));
    const result = await pool.query(
      `INSERT INTO users (full_name, phone, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, full_name, phone`,
      [String(full_name).trim(), String(phone).trim(), passwordHash]
    );
    res.status(201).json({ user: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'رقم الهاتف مسجل مسبقاً' });
    }
    console.error(err);
    res.status(500).json({ error: 'تعذر إنشاء الحساب' });
  }
});

// تسجيل الدخول
app.post('/api/auth/login', async (req, res) => {
  const { phone, password } = req.body;
  if (!phone || !password) {
    return res.status(400).json({ error: 'رقم الهاتف وكلمة المرور مطلوبان' });
  }

  try {
    const result = await pool.query(
      'SELECT id, full_name, phone, password_hash FROM users WHERE phone = $1',
      [String(phone).trim()]
    );
    const user = result.rows[0];
    if (!user || !verifyPin(String(password), user.password_hash)) {
      return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
    }
    res.json({ user: { id: user.id, full_name: user.full_name, phone: user.phone } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'تعذر تسجيل الدخول' });
  }
});

// تغيير كلمة سر المدير
app.post('/api/admin/change-password', (req, res) => {
  const { current_pin, new_pin } = req.body;
  if (!current_pin || !new_pin || String(new_pin).length < 4) {
    return res.status(400).json({ error: 'كلمة السر الجديدة يجب أن تكون 4 أحرف على الأقل' });
  }
  if (!verifyPin(String(current_pin), adminPinHash)) {
    return res.status(401).json({ error: 'كلمة السر الحالية غير صحيحة' });
  }
  adminPinHash = hashPin(String(new_pin));
  res.json({ ok: true, message: 'تم تحديث كلمة سر المدير' });
});

// إنشاء مشوار داخل المدينة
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

// البحث عن رحلات السفر بين الولايات
app.get('/api/trips/intercity', async (req, res) => {
  const { from_state, to_state, date } = req.query;

  const conditions = ["status = 'scheduled'", 'available_seats > 0'];
  const params = [];

  if (from_state) {
    params.push(String(from_state));
    conditions.push(`from_state = $${params.length}`);
  }
  if (to_state) {
    params.push(String(to_state));
    conditions.push(`to_state = $${params.length}`);
  }
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
      return res.status(400).json({ error: 'صيغة التاريخ يجب أن تكون YYYY-MM-DD' });
    }
    params.push(String(date));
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

// حجز مقاعد في رحلة بين الولايات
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

// تحديث موقع السائق
app.post('/api/drivers/:driverId/location', async (req, res) => {
  const driverId = Number(req.params.driverId);
  const { lat, lng } = req.body;

  if (
    !Number.isInteger(driverId) ||
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 || lat > 90 ||
    lng < -180 || lng > 180
  ) {
    return res.status(400).json({ error: 'الإحداثيات غير صحيحة' });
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
