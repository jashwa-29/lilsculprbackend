const Razorpay = require('razorpay');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const Student = require('../models/student.model');
const Batch = require('../models/Batch.model');
const Config = require('../models/config.model');
const FeeRecord = require('../models/FeeRecord.model');
const AttendanceRecord = require('../models/AttendanceRecord.model');
const CompensationRecord = require('../models/CompensationRecord.model');
const FlexiBatch = require('../models/FlexiBatch.model');
const emailService = require('../services/email.service');
const enrollmentWebhook = require('./webhooks/enrollment.webhook');
const { syncStudentPaymentStatus, ensureMonthlyFeeRecords } = require('../services/syncFeeStatus.service');

// Initialize Razorpay
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// Configure Nodemailer
const transporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST,
  port: process.env.EMAIL_PORT,
  secure: false,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

/**
 * Send welcome email to parents
 */
const sendWelcomeEmail = async (student) => {
  if (!student.email) return;

  const mailOptions = {
    from: `Lil Sculpr <${process.env.EMAIL_FROM}>`,
    to: student.email,
    subject: 'Welcome to Lil Sculpr Clay Modelling Academy! 🎉',
    html: `
      <div style="font-family: sans-serif; max-width: 600px; margin: auto;">
        <h2>Welcome to Lil Sculpr!</h2>
        <p>Dear ${student.parentName},</p>
        <p>We have successfully received the enrollment for <strong>${student.childName}</strong>.</p>
        <p><strong>Enrollment ID:</strong> ${student.enrollmentId}</p>
        <p><strong>Payment ID:</strong> ${student.razorpayPaymentId}</p>
        <p><strong>Class Type:</strong> ${student.classType === 'offline' ? 'Offline (Chennai)' : 'Online (Live)'}</p>
        <p><strong>Batch:</strong> ${student.dayId} - ${student.time}</p>
        <p><strong>Payment Details:</strong> ₹${student.amountPaid} (Includes First Month Fee${student.kitOptIn ? ' + Enrollment Kit' : ''})</p>
        ${student.paymentStatus === 'Pending' ? '<p style="color: #e67e22;"><strong>⚠️ Payment Status: Pending</strong> - Please complete payment within 24 hours.</p>' : ''}
        <p>Our team will reach out to you on WhatsApp within 24 hours to confirm the slot and share further details.</p>
        <br>
        <p>Warm Regards,</p>
        <p><strong>Lil Sculpr Academy</strong></p>
      </div>
    `,
  };

  try {
    await transporter.sendMail(mailOptions);
  } catch (error) {
    console.error('Error sending email:', error);
  }
};

/**
 * Generates a unique enrollment ID with automatic retry on duplicate key error.
 * Format: LS-YYYY-XXXX where XXXX is a zero-padded sequence number (4 digits).
 * Supports up to 9999 students per year. If more than 9999, padding adjusts automatically.
 */
const generateEnrollmentId = async (retryCount = 0) => {
  const year = new Date().getFullYear();
  const startOfYear = new Date(year, 0, 1);
  const endOfYear = new Date(year, 11, 31, 23, 59, 59);

  const count = await Student.countDocuments({
    createdAt: { $gte: startOfYear, $lte: endOfYear }
  });

  // Use 4-digit padding by default (supports up to 9999 students per year)
  // If more than 9999 students, increase padding dynamically
  let padding = 4;
  const nextNumber = count + 1;
  if (nextNumber > 9999) padding = String(nextNumber).length;
  const sequence = nextNumber.toString().padStart(padding, '0');
  const newId = `LS-${year}-${sequence}`;

  // Check for existing ID (avoid race condition)
  const existing = await Student.findOne({ enrollmentId: newId });
  if (existing) {
    // If the ID exists and we haven't retried too many times, try again
    if (retryCount < 5) {
      console.warn(`⚠️ Duplicate enrollment ID generated: ${newId}. Retrying (attempt ${retryCount + 1})...`);
      // Add a tiny delay to avoid tight loop
      await new Promise(resolve => setTimeout(resolve, 10));
      return generateEnrollmentId(retryCount + 1);
    } else {
      // Fallback: use timestamp-based unique ID to guarantee uniqueness
      console.error(`❌ Failed to generate unique enrollment ID after ${retryCount} retries. Using fallback.`);
      return `LS-${year}-${Date.now().toString(36).toUpperCase()}`;
    }
  }

  return newId;
};

/**
 * Helper: Get current month/year string
 */
const getCurrentMonthYear = () => {
  const d = new Date();
  return d.toLocaleString('en-IN', { month: 'long', year: 'numeric' });
};

/**
 * Helper: Parse and validate a flexi-batch schedule from request body.
 * Expected shape: [{ day, time, timeStart, timeEnd }, ...] — exactly 2 distinct days.
 * Returns { schedule } on success, or { error } when invalid.
 */
const parseFlexiSchedule = (rawSchedule) => {
  if (!rawSchedule) {
    return { error: 'Flexi-batch schedule is required.' };
  }

  let schedule;
  try {
    schedule = typeof rawSchedule === 'string' ? JSON.parse(rawSchedule) : rawSchedule;
  } catch (e) {
    return { error: 'Invalid flexi-schedule format.' };
  }

  if (!Array.isArray(schedule) || schedule.length !== 2) {
    return { error: 'Please select exactly 2 days for flexi-batch.' };
  }

  const validDays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

  for (const slot of schedule) {
    if (!validDays.includes(slot.day)) {
      return { error: `Invalid day: ${slot.day}. Must be a valid day of the week.` };
    }
    if (!slot.time || !slot.timeStart || !slot.timeEnd) {
      return { error: 'Each schedule item must have time, timeStart, and timeEnd fields.' };
    }
  }

  const uniqueDays = new Set(schedule.map(s => s.day));
  if (uniqueDays.size !== 2) {
    return { error: 'Please select 2 different days.' };
  }

  return { schedule };
};

/**
 * Helper: Auto-create fee record for first month
 */
const createFirstMonthFeeRecord = async (student) => {
  const monthYear = getCurrentMonthYear();
  const [month, year] = monthYear.split(' ');
  
  // Determine base fee
  const baseFee = student.classType === 'offline' ? 2500 : 2200;
  const totalAmount = student.kitOptIn ? baseFee + 2000 : baseFee;
  
  // Check if fee record already exists
  const existing = await FeeRecord.findOne({
    studentId: student._id,
    month,
    year: Number(year)
  });
  
  if (!existing) {
    // ═══ FIX: Use student.paymentStatus to determine the initial status ═══
    // If paymentStatus is 'Completed', the first month should be marked as 'Paid'
    const isPaid = student.paymentStatus === 'Completed';
    
    const feeRecord = new FeeRecord({
      studentId: student._id,
      enrollmentId: student.enrollmentId,
      childName: student.childName,
      parentName: student.parentName,
      email: student.email,
      contact1: student.contact1,
      month,
      year: Number(year),
      amount: totalAmount,
      status: isPaid ? 'Paid' : 'Pending',
      paymentMethod: isPaid ? (student.paymentMethod || 'Razorpay') : null,
      paidAt: isPaid ? new Date() : null,
      razorpayOrderId: student.razorpayOrderId || null,
      razorpayPaymentId: student.razorpayPaymentId || null,
      notes: isPaid 
        ? `First month fee paid via enrollment${student.razorpayPaymentId ? ' (' + student.razorpayPaymentId + ')' : ''}` 
        : 'First month fee pending - will be collected later'
    });
    await feeRecord.save();
    console.log(`✅ First month fee record created for ${student.childName}: ${month} ${year} (${isPaid ? 'Paid' : 'Pending'})`);
  } else {
    // ═══ FIX: If fee record exists but is pending and student payment is completed, update it ═══
    if (existing.status === 'Pending' && student.paymentStatus === 'Completed') {
      existing.status = 'Paid';
      existing.paymentMethod = student.paymentMethod || 'Razorpay';
      existing.paidAt = new Date();
      existing.razorpayOrderId = existing.razorpayOrderId || student.razorpayOrderId || null;
      existing.razorpayPaymentId = existing.razorpayPaymentId || student.razorpayPaymentId || null;
      existing.notes = `First month fee paid via enrollment (updated)${student.razorpayPaymentId ? ' (' + student.razorpayPaymentId + ')' : ''}`;
      await existing.save();
      console.log(`✅ Updated fee record for ${student.childName} from Pending to Paid`);
    }
  }
};

/**
 * Sync a student's admission payment status with their fee records
 * This ensures that if a student's paymentStatus is 'Completed', 
 * their current month's fee record is also marked as 'Paid'
 */
const syncPaymentStatusWithFeeRecords = async (student) => {
  if (student.paymentStatus !== 'Completed') return;

  const now = new Date();
  const currentMonth = now.toLocaleString('en-IN', { month: 'long' });
  const currentYear = now.getFullYear();

  // ─── Helper: ensure a paid fee record exists for a given month/year ───
  const ensurePaidRecord = async (month, year) => {
    const existing = await FeeRecord.findOne({ studentId: student._id, month, year });
    if (!existing) {
      const baseFee = student.classType === 'offline' ? 2500 : 2200;
      const totalAmount = student.kitOptIn ? baseFee + 2000 : baseFee;
      const feeRecord = new FeeRecord({
        studentId: student._id,
        enrollmentId: student.enrollmentId,
        childName: student.childName,
        parentName: student.parentName,
        email: student.email,
        contact1: student.contact1,
        month,
        year,
        amount: totalAmount,
        status: 'Paid',
        paymentMethod: student.paymentMethod || 'Razorpay',
        paidAt: new Date(),
        razorpayOrderId: student.razorpayOrderId || null,
        razorpayPaymentId: student.razorpayPaymentId || null,
        notes: `First month fee paid via enrollment (${student.enrollmentId || 'Manual'})`
      });
      await feeRecord.save();
      console.log(`✅ Synced fee record for ${student.childName}: ${month} ${year} (Paid)`);
    } else if (existing.status === 'Pending') {
      existing.status = 'Paid';
      existing.paymentMethod = student.paymentMethod || 'Razorpay';
      existing.paidAt = new Date();
      existing.razorpayOrderId = existing.razorpayOrderId || student.razorpayOrderId || null;
      existing.razorpayPaymentId = existing.razorpayPaymentId || student.razorpayPaymentId || null;
      existing.notes = `Marked as Paid based on admission payment (${student.enrollmentId || 'Manual'})`;
      await existing.save();
      console.log(`✅ Updated fee record for ${student.childName}: ${month} ${year} (Pending → Paid)`);
    }
  };

  // Always sync the current month
  await ensurePaidRecord(currentMonth, currentYear);

  // Also sync the enrollment month if it differs from current month
  // (covers students whose feeStartMonth was set to a prior month)
  if (student.feeStartMonth) {
    const parts = student.feeStartMonth.split(' '); // e.g. "July 2026"
    if (parts.length === 2) {
      const enrollMonth = parts[0];
      const enrollYear = parseInt(parts[1]);
      if (!isNaN(enrollYear) && (enrollMonth !== currentMonth || enrollYear !== currentYear)) {
        await ensurePaidRecord(enrollMonth, enrollYear);
      }
    }
  }
};

/**
 * Safety net for the webhook-driven payment flow.
 *
 * Razorpay may deliver the `payment.captured` webhook BEFORE the browser posts
 * the enrollment form. When that happens the webhook cannot find the student
 * yet, so we reconcile here: we ask Razorpay whether the payment is captured
 * and, if so, run the exact same idempotent finaliser the webhook uses.
 *
 * Both paths share `finalizeEnrollmentPayment`, so whoever runs first performs
 * the writes and the second one detects the completed state and returns early.
 */
const reconcileEnrollmentPayment = async (studentId, razorpayPaymentId) => {
  if (!razorpayPaymentId || razorpayPaymentId === 'direct_payment') return false;

  const student = await Student.findById(studentId);
  if (!student) return false;

  // The webhook already finalised it
  if (student.paymentStatus === 'Completed') return true;

  const payment = await razorpay.payments.fetch(razorpayPaymentId);
  if (!payment || payment.status !== 'captured') {
    console.log(`⏳ Reconcile: payment ${razorpayPaymentId} not captured yet (${payment ? payment.status : 'unknown'}) — webhook will finalise it`);
    return false;
  }

  return enrollmentWebhook.finalizeEnrollmentPayment(student, payment, 'reconcile');
};

/**
 * POST /api/enrollment/create-order
 * Create a Razorpay order
 * UPDATED: Accepts batchId and validates batch capacity before creating order
 */
exports.createOrder = async (req, res) => {
  try {
    const { classType, kitOptIn, batchId } = req.body;
    
    if (!classType) {
      return res.status(400).json({ success: false, error: 'classType is required' });
    }

    // ═══ Validate batch if batchId provided ═══
    let batch = null;
    if (batchId) {
      batch = await Batch.findById(batchId);
      if (!batch) {
        return res.status(400).json({ success: false, error: 'Invalid batch ID. Please select a valid batch.' });
      }
      if (batch.enrolledStudents.length >= batch.capacity) {
        return res.status(400).json({ success: false, error: 'This batch is full. Please select another time slot.' });
      }
    }

    let amount = classType === 'offline' ? 2500 : 2200;
    if (kitOptIn) { amount += 2000; }
    // ⚠️ TEST MODE (uncomment to test with ₹1):
    // let amount = 1;

    const options = {
      amount: amount * 100,
      currency: 'INR',
      receipt: `enroll_${Date.now()}`,
      notes: {
        flowType: 'enrollment',         // ⬅️ REQUIRED for webhook routing
        classType,
        kitOptIn: String(!!kitOptIn),
      },
    };

    const order = await razorpay.orders.create(options);
    res.json({ 
      success: true, 
      order, 
      amount, 
      key_id: process.env.RAZORPAY_KEY_ID,
      batch: batch ? { id: batch._id, type: batch.type, dayId: batch.dayId, time: batch.time } : null
    });
  } catch (error) {
    console.error('Create Order Error:', error);
    res.status(500).json({ success: false, error: 'Failed to create order' });
  }
};

/**
 * POST /api/enrollment/submit
 * Handles form submission after payment
 * UPDATED: Accepts batchId, links student to batch document, adds student to batch's enrolledStudents
 */
exports.submitEnrollment = async (req, res) => {
  try {
    const {
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature,
      childName,
      childAge,
      dateOfBirth,
      childClass,
      schoolName,
      parentName,
      contact1,
      contact2,
      email,
      classType,
      dayId,
      time,
      slotKey,
      kitOptIn,
      amountPaid,
      batchId, // ← CRITICAL: Accept batchId from frontend
      batchType, // 'regular' or 'flexi'
      flexiSchedule, // JSON string of selected flexi days/time
      flexiNotes
    } = req.body;

    // Validate Signature
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(razorpayOrderId + '|' + razorpayPaymentId)
      .digest('hex');

    if (expectedSignature !== razorpaySignature) {
      return res.status(400).json({ success: false, error: 'Invalid payment signature' });
    }

    // Process Photo
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Child photograph is required' });
    }
    const photoUrl = `/uploads/${req.file.filename}`;

    // ═══ FLEXI-BATCH: parse & validate schedule ═══
    const isFlexi = batchType === 'flexi';
    let parsedFlexiSchedule = null;
    if (isFlexi) {
      const parsed = parseFlexiSchedule(flexiSchedule);
      if (parsed.error) {
        return res.status(400).json({ success: false, error: parsed.error });
      }
      parsedFlexiSchedule = parsed.schedule;
    }

    const enrollmentId = await generateEnrollmentId();
    const currentMonthYear = getCurrentMonthYear();

    let ageString = childAge || '—';
    if (dateOfBirth) {
      const dob = new Date(dateOfBirth);
      const age = new Date().getFullYear() - dob.getFullYear();
      ageString = `${age} years`;
    }

    // ═══ CRITICAL: Find or create batch ═══
    let batchDoc = null;
    if (!isFlexi) {
      if (batchId) {
        batchDoc = await Batch.findById(batchId);
        if (!batchDoc) {
          return res.status(400).json({ success: false, error: 'Invalid batch ID provided' });
        }
      } else {
        // Fallback: find by classType + dayId + time
        batchDoc = await Batch.findOne({ type: classType, dayId, time, status: { $in: ['active', 'filling'] } });
        if (!batchDoc) {
          // Auto-create if missing (safety net)
          batchDoc = new Batch({ type: classType, dayId, time, capacity: 8, status: 'active', instructor: 'Admin' });
          await batchDoc.save();
          console.log(`✅ Auto-created batch: ${classType}|${dayId}|${time}`);
        }
      }

      // Check batch capacity
      if (batchDoc.enrolledStudents.length >= batchDoc.capacity) {
        return res.status(400).json({ success: false, error: 'This batch is full. Please select another time slot.' });
      }
    }

    // ═══ FLEXI-BATCH: derive required student fields from first selected slot ═══
    const flexiDayId = isFlexi ? parsedFlexiSchedule[0].day : dayId;
    const flexiTime = isFlexi ? parsedFlexiSchedule[0].time : time;
    const flexiSlotKey = isFlexi
      ? `flexi|${parsedFlexiSchedule.map(s => s.day).join('+')}`
      : slotKey;

    const student = new Student({
      enrollmentId,
      childName,
      childAge: ageString,
      dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null,
      childClass,
      schoolName,
      parentName,
      contact1,
      contact2,
      email,
      classType,
      dayId: flexiDayId,
      time: flexiTime,
      slotKey: flexiSlotKey,
      kitOptIn: kitOptIn === 'true' || kitOptIn === true,
      photoUrl,
      // ⚠️ Do NOT mark paid here — the webhook (payment.captured) finalises it
      paymentStatus: 'Pending',
      paymentMethod: 'Razorpay',
      razorpayOrderId,
      razorpayPaymentId,
      amountPaid: Number(amountPaid),
      feeCoverage: 'pending_first_month',
      feeStartMonth: currentMonthYear,
      feeStartDate: new Date(),
      status: 'active',
      enrollmentStatus: 'pending',
      currentLevel: 0,
      levelHistory: [],
      levelStartedAt: null,
      // ═══ CRITICAL: Link student to batch ═══
      batchId: isFlexi ? null : batchDoc._id,
      batchJoinedDate: new Date(),
      // ═══ FLEXI-BATCH FLAG ═══
      isFlexiBatch: isFlexi
    });

    await student.save();

    // ═══ Add student to batch's enrolledStudents list ═══
    if (batchDoc) {
      await Batch.findByIdAndUpdate(batchDoc._id, {
        $addToSet: { enrolledStudents: student._id }
      });
    }

    // ═══ FLEXI-BATCH: create flexi-batch record ═══
    if (isFlexi) {
      const flexiBatch = new FlexiBatch({
        studentId: student._id,
        schedule: parsedFlexiSchedule,
        classType,
        status: 'active',
        notes: flexiNotes || ''
      });
      await flexiBatch.save();

      // CRITICAL: Link flexi-batch to student
      const dayShortMap = {
        'Monday': 'Mon', 'Tuesday': 'Tue', 'Wednesday': 'Wed', 'Thursday': 'Thu',
        'Friday': 'Fri', 'Saturday': 'Sat', 'Sunday': 'Sun'
      };
      const daysFull = parsedFlexiSchedule.map(s => s.day);
      const daysShort = daysFull.map(d => dayShortMap[d] || d);
      const daysText = daysShort.join('/');       // e.g., "Tue/Wed"
      const daysFullText = daysFull.join(' & ');  // e.g., "Tuesday & Wednesday"
      const timeText = parsedFlexiSchedule[0]?.time || '';
      student.isFlexiBatch = true;
      student.flexiBatchId = flexiBatch._id;
      student.batchId = null; // Clear regular batch
      student.dayId = daysText; // Short display: "Tue/Wed"
      student.dayIdFull = daysFullText; // Full: "Tuesday & Wednesday"
      student.time = timeText; // Show actual time
      student.slotKey = `flexi-${student._id}`;
      student.batchDisplayName = `${daysText} at ${timeText}`;
      student.batchDisplayFull = `${daysFullText} at ${timeText}`;
      await student.save();
      console.log(`✅ Flexi-batch record created for ${student.childName} (${student.enrollmentId})`);
    }

    // ═══ PAYMENT FINALISATION ═══
    // The Razorpay webhook (payment.captured) is the single source of truth:
    //   - flips paymentStatus to 'Completed'
    //   - creates the first-month FeeRecord as 'Paid'
    //   - sends the welcome email
    //
    // Razorpay can deliver that webhook BEFORE this form reaches the server.
    // To close that race we reconcile here: if the payment is already captured
    // at Razorpay, we run the exact same idempotent finaliser the webhook uses.
    let paymentFinalised = false;
    try {
      paymentFinalised = await reconcileEnrollmentPayment(student._id, razorpayPaymentId);
    } catch (reconcileError) {
      console.warn('⚠️ Payment reconciliation skipped:', reconcileError.message);
    }

    const finalStudent = paymentFinalised ? (await Student.findById(student._id)) || student : student;

    res.status(201).json({ 
      success: true, 
      student: finalStudent,
      batch: batchDoc ? { id: batchDoc._id, type: batchDoc.type, dayId: batchDoc.dayId, time: batchDoc.time } : null,
      message: paymentFinalised
        ? 'Enrollment successful! Student is ready to start their level journey.'
        : 'Enrollment submitted. Payment confirmation in progress.',
      paymentConfirmationStatus: paymentFinalised ? 'completed' : 'pending',
    });
  } catch (error) {
    console.error('Submit Enrollment Error:', error);
    res.status(500).json({ success: false, error: 'Failed to submit enrollment' });
  }
};

/**
 * POST /api/enrollment/manual
 * Admin-only: Manually enroll a student with offline payment
 */
exports.manualEnrollment = async (req, res) => {
  try {
    const {
      childName, childAge, dateOfBirth, childClass, schoolName,
      parentName, contact1, contact2, email,
      classType, dayId, time, slotKey,
      kitOptIn, amountPaid, offlinePaymentRef,
      paymentMethod,
      paymentStatus,
      currentLevel, // Allow admin to set initial level
      batchType, // 'regular' or 'flexi'
      flexiSchedule, // JSON string of selected flexi days/time
      flexiNotes
    } = req.body;

    // ═══ FLEXI-BATCH: parse & validate schedule ═══
    const isFlexi = batchType === 'flexi';
    let parsedFlexiSchedule = null;
    if (isFlexi) {
      const parsed = parseFlexiSchedule(flexiSchedule);
      if (parsed.error) {
        return res.status(400).json({ success: false, error: parsed.error });
      }
      parsedFlexiSchedule = parsed.schedule;
    }

    // Basic validation
    if (!childName || !parentName || !contact1 || !classType) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }

    if (!isFlexi && (!dayId || !time || !slotKey)) {
      return res.status(400).json({ success: false, error: 'Missing required fields' });
    }

    // Photo is optional for manual entry
    let photoUrl = '';
    if (req.file) {
      photoUrl = `/uploads/${req.file.filename}`;
    }

    const enrollmentId = await generateEnrollmentId();

    // Look up the matching batch
    let batchDoc = null;
    if (!isFlexi) {
      const batchIdFromBody = req.body.batchId;
      if (batchIdFromBody) {
        batchDoc = await Batch.findById(batchIdFromBody);
      } else {
        batchDoc = await Batch.findOne({ type: classType, dayId, time, status: { $in: ['active', 'filling'] } });
      }

      if (!batchDoc) {
        return res.status(400).json({
          success: false,
          error: `Invalid batch slot: No active batch found for ${classType} / ${dayId} / ${time}.`
        });
      }
    }

    // ═══ FLEXI-BATCH: derive required student fields from first selected slot ═══
    const flexiDayId = isFlexi ? parsedFlexiSchedule[0].day : dayId;
    const flexiTime = isFlexi ? parsedFlexiSchedule[0].time : time;
    const flexiSlotKey = isFlexi
      ? `flexi|${parsedFlexiSchedule.map(s => s.day).join('+')}`
      : slotKey;

    const isPaid = paymentStatus === 'completed' || paymentStatus === 'Paid';
    const finalPaymentStatus = isPaid ? 'Completed' : 'Pending';
    const paymentMethodValue = paymentMethod || 'Cash';
    
    const paymentRef = offlinePaymentRef || (isPaid ? `PAID-${Date.now()}` : `PENDING-${Date.now()}`);
    const paymentId = isPaid ? paymentRef : `PENDING-${Date.now()}`;

    const currentMonthYear = getCurrentMonthYear();
    
    // Use provided level or default to 0 (newbie)
    const studentLevel = parseInt(currentLevel) || 0;
    
    // If level is set to 0, enrollmentStatus should be 'pending'
    // If level > 0, enrollmentStatus should be 'active'
    const enrollmentStatus = studentLevel > 0 ? 'active' : 'pending';
    
    let levelHistory = [];
    let levelStartedAt = null;

    if (studentLevel > 0) {
      // Generate history for ALL levels up to the current level
      for (let i = 1; i <= studentLevel; i++) {
        levelHistory.push({
          level: i,
          startedDate: i === 1 ? new Date() : new Date(), // Could use creation date
          completedDate: i === studentLevel ? null : new Date(),
          certificateIssued: false
        });
      }
      levelStartedAt = new Date();
    }

    // Calculate age from dateOfBirth if provided
    let ageString = childAge || '—';
    if (dateOfBirth) {
      const dob = new Date(dateOfBirth);
      const age = new Date().getFullYear() - dob.getFullYear();
      ageString = `${age} years`;
    }

    const student = new Student({
      enrollmentId,
      childName,
      childAge: ageString,
      dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null,
      childClass: childClass || '—',
      schoolName: schoolName || '—',
      parentName,
      contact1,
      contact2: contact2 || '—',
      email: email || '',
      classType,
      dayId: flexiDayId,
      time: flexiTime,
      slotKey: flexiSlotKey,
      kitOptIn: kitOptIn === 'true' || kitOptIn === true,
      photoUrl,
      paymentStatus: finalPaymentStatus,
      paymentMethod: paymentMethodValue,
      razorpayOrderId: null,
      razorpayPaymentId: paymentId,
      amountPaid: Number(amountPaid) || 0,
      feeCoverage: isPaid ? 'first_month' : 'pending_first_month',
      feeStartMonth: currentMonthYear,
      feeStartDate: new Date(),
      status: 'active',
      enrollmentStatus: enrollmentStatus,
      batchId: isFlexi ? null : batchDoc._id,
      currentLevel: studentLevel,
      levelHistory: levelHistory,
      levelStartedAt: levelStartedAt,
      batchJoinedDate: new Date(),
      isFlexiBatch: isFlexi
    });

    await student.save();

    // Add student to batch
    if (batchDoc) {
      await Batch.findByIdAndUpdate(batchDoc._id, {
        $addToSet: { enrolledStudents: student._id }
      });
    }

    // ═══ FLEXI-BATCH: create flexi-batch record ═══
    if (isFlexi) {
      const flexiBatch = new FlexiBatch({
        studentId: student._id,
        schedule: parsedFlexiSchedule,
        classType,
        status: 'active',
        notes: flexiNotes || ''
      });
      await flexiBatch.save();

      // CRITICAL: Link flexi-batch to student
      const dayShortMap = {
        'Monday': 'Mon', 'Tuesday': 'Tue', 'Wednesday': 'Wed', 'Thursday': 'Thu',
        'Friday': 'Fri', 'Saturday': 'Sat', 'Sunday': 'Sun'
      };
      const daysFull = parsedFlexiSchedule.map(s => s.day);
      const daysShort = daysFull.map(d => dayShortMap[d] || d);
      const daysText = daysShort.join('/');       // e.g., "Tue/Wed"
      const daysFullText = daysFull.join(' & ');  // e.g., "Tuesday & Wednesday"
      const timeText = parsedFlexiSchedule[0]?.time || '';
      student.isFlexiBatch = true;
      student.flexiBatchId = flexiBatch._id;
      student.batchId = null; // Clear regular batch
      student.dayId = daysText; // Short display: "Tue/Wed"
      student.dayIdFull = daysFullText; // Full: "Tuesday & Wednesday"
      student.time = timeText; // Show actual time
      student.slotKey = `flexi-${student._id}`;
      student.batchDisplayName = `${daysText} at ${timeText}`;
      student.batchDisplayFull = `${daysFullText} at ${timeText}`;
      await student.save();
      console.log(`✅ Flexi-batch record created for ${student.childName} (${student.enrollmentId})`);
    }

    await createFirstMonthFeeRecord(student);
    await syncPaymentStatusWithFeeRecords(student);

    if (email) {
      if (isFlexi) {
        try {
          const flexiBatch = await FlexiBatch.findOne({ studentId: student._id });
          await emailService.sendFlexiBatchConfirmation(student, flexiBatch);
        } catch (emailError) {
          console.warn('⚠️ Failed to send flexi-batch confirmation email:', emailError.message);
        }
      } else {
        sendWelcomeEmail(student);
      }
    }

    const statusMsg = studentLevel > 0
      ? `Student enrolled at Level ${studentLevel}!`
      : 'Student enrolled as a newbie (Level 0). Please start their level journey when ready.';

    res.status(201).json({ 
      success: true, 
      student,
      message: statusMsg,
      paymentStatus: finalPaymentStatus,
      currentLevel: studentLevel,
      levelStarted: studentLevel > 0
    });
  } catch (error) {
    console.error('Manual Enrollment Error:', error);
    res.status(500).json({ success: false, error: 'Failed to save manual enrollment: ' + error.message });
  }
};

/**
 * GET /api/enrollment/students
 * Fetch all students
 */
exports.getStudents = async (req, res) => {
  try {
    const students = await Student.find().sort({ createdAt: -1 });
    res.json({ success: true, students });
  } catch (error) {
    console.error('Get Students Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch students' });
  }
};

/**
 * GET /api/enrollment/payment-status/:id
 * Lightweight, public, PII-free endpoint used by the website to poll whether
 * the webhook has confirmed the enrollment payment yet.
 */
exports.getPaymentStatus = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id)
      .select('enrollmentId childName paymentStatus paymentMethod razorpayPaymentId feeCoverage');
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }
    res.json({
      success: true,
      student: {
        id: student._id,
        enrollmentId: student.enrollmentId,
        childName: student.childName,
        paymentStatus: student.paymentStatus,
        paymentMethod: student.paymentMethod,
        razorpayPaymentId: student.razorpayPaymentId,
        feeCoverage: student.feeCoverage,
      },
    });
  } catch (error) {
    console.error('Get Payment Status Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch payment status' });
  }
};

/**
 * PUT /api/enrollment/students/:id
 * Update student
 */
exports.updateStudentStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const student = await Student.findByIdAndUpdate(
      req.params.id,
      { status },
      { new: true }
    );
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });
    res.json({ success: true, student });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to update student' });
  }
};

/**
 * PUT /api/enrollment/students/:id
 * Update student - Generic update
 */
exports.updateStudent = async (req, res) => {
  try {
    const updates = req.body;
    const student = await Student.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true }
    );
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });
    
    // If payment status was updated to Completed, update fee record
    if (updates.paymentStatus === 'Completed' && student.feeCoverage === 'pending_first_month') {
      student.feeCoverage = 'first_month';
      await student.save();
      
      await syncPaymentStatusWithFeeRecords(student);
    }
    
    res.json({ success: true, student });
  } catch (error) {
    console.error('Update Student Error:', error);
    res.status(500).json({ success: false, error: 'Failed to update student' });
  }
};

/**
 * DELETE /api/enrollment/students/:id
 * Delete a student
 */
exports.deleteStudent = async (req, res) => {
  try {
    const student = await Student.findByIdAndDelete(req.params.id);
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });
    res.json({ success: true, message: 'Student deleted successfully' });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to delete student' });
  }
};

/**
 * GET /api/enrollment/batches
 * Fetch batches configuration and dynamic slot counts
 */
exports.getBatches = async (req, res) => {
  try {
    let config = await Config.findOne({ key: 'BATCHES' });
    if (!config) {
      const defaultBatches = {
        offline: {
            label: "Offline",
            days: [
                { id: "monfri", label: "Monday & Friday", slots: ["3:00–4:00 PM", "4:00–5:00 PM", "5:00–6:00 PM", "6:00–7:00 PM"] },
                { id: "tuethu", label: "Tuesday & Thursday", slots: ["3:00–4:00 PM", "4:00–5:00 PM", "5:00–6:00 PM", "6:00–7:00 PM"] },
                { id: "satsu", label: "Saturday & Sunday", slots: ["10:00–11:00 AM", "11:00 AM–12:00 PM", "12:00–1:00 PM", "2:00–3:00 PM", "3:00–4:00 PM", "4:00–5:00 PM"] }
            ]
        },
        online: {
            label: "Online",
            days: [
                { id: "monfri", label: "Monday & Friday", slots: ["4:00–5:00 PM"] },
                { id: "tuethu", label: "Tuesday & Thursday", slots: ["4:00–5:00 PM"] },
                { id: "satsu", label: "Saturday & Sunday", slots: ["4:00–5:00 PM"] }
            ]
        }
      };
      config = new Config({ key: 'BATCHES', value: defaultBatches });
      await config.save();
    }

    const students = await Student.find({ status: { $ne: 'cancelled' } }, 'slotKey');
    const slotCounts = {};
    students.forEach(s => {
      if (s.slotKey) {
        slotCounts[s.slotKey] = (slotCounts[s.slotKey] || 0) + 1;
      }
    });

    res.json({ 
      success: true, 
      batches: config.value,
      slotCounts: slotCounts,
      maxPerSlot: 8 
    });
  } catch (error) {
    console.error('Get Batches Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch batches configuration' });
  }
};

/**
 * PUT /api/enrollment/batches
 * Update batches configuration
 */
exports.updateBatches = async (req, res) => {
  try {
    const { batches } = req.body;
    if (!batches) return res.status(400).json({ success: false, error: 'Batches data is required' });

    let config = await Config.findOne({ key: 'BATCHES' });
    if (!config) {
      config = new Config({ key: 'BATCHES', value: batches });
    } else {
      config.value = batches;
    }
    await config.save();

    res.json({ success: true, batches: config.value, message: 'Batches updated successfully' });
  } catch (error) {
    console.error('Update Batches Error:', error);
    res.status(500).json({ success: false, error: 'Failed to update batches configuration' });
  }
};

/**
 * GET /api/enrollment/students/:id/fees
 * Fetch all fee records for a specific student
 */
exports.getStudentFees = async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }

    const fees = await FeeRecord.find({ studentId: req.params.id }).sort({ year: 1, month: 1 });

    // Enrich old records that predate the razorpayOrderId/razorpayPaymentId fields:
    //  1. First (enrollment) month → copy the student's payment details
    //  2. Other records → parse payment reference out of the notes field
    const feeStartParts = (student.feeStartMonth || '').trim().split(/\s+/);
    const enrollMonth = feeStartParts[0] || null;
    const enrollYear = feeStartParts[1] ? Number(feeStartParts[1]) : null;

    const enriched = fees.map(f => {
      const rec = f.toObject();
      if (!rec.razorpayOrderId && enrollMonth && rec.month === enrollMonth && Number(rec.year) === enrollYear) {
        rec.razorpayOrderId = student.razorpayOrderId || null;
      }
      if (!rec.razorpayPaymentId && enrollMonth && rec.month === enrollMonth && Number(rec.year) === enrollYear) {
        rec.razorpayPaymentId = student.razorpayPaymentId || null;
      }
      if (!rec.razorpayPaymentId && rec.notes) {
        const rzpMatch = String(rec.notes).match(/Razorpay\s*-\s*([A-Za-z0-9_\-]+)/i);
        if (rzpMatch) rec.razorpayPaymentId = rzpMatch[1];
        const refMatch = String(rec.notes).match(/\b(MANUAL|OFFLINE|PENDING)-[A-Za-z0-9_\-]+/);
        if (!rec.razorpayPaymentId && refMatch) rec.razorpayPaymentId = refMatch[0];
      }
      return rec;
    });

    res.json({ success: true, fees: enriched });
  } catch (error) {
    console.error('Get Student Fees Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch fee records' });
  }
};

/**
 * POST /api/enrollment/students/:id/fees
 * Create or update a fee record for a specific month/year
 */
exports.upsertStudentFee = async (req, res) => {
  try {
    const { month, year, amount, status, paymentMethod, notes, razorpayOrderId, razorpayPaymentId } = req.body;
    if (!month || !year) {
      return res.status(400).json({ success: false, error: 'Month and year are required' });
    }

    const student = await Student.findById(req.params.id);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }

    const feeData = {
      studentId: student._id,
      enrollmentId: student.enrollmentId,
      childName: student.childName,
      parentName: student.parentName,
      email: student.email,
      contact1: student.contact1,
      month,
      year: Number(year),
      amount: Number(amount) || 0,
      status: status || 'Pending',
      paymentMethod: paymentMethod || null,
      razorpayOrderId: razorpayOrderId || null,
      razorpayPaymentId: razorpayPaymentId || null,
      notes: notes || '',
      paidAt: status === 'Paid' ? new Date() : null
    };

    const fee = await FeeRecord.findOneAndUpdate(
      { studentId: student._id, month, year: Number(year) },
      { $set: feeData },
      { upsert: true, new: true }
    );

    // Sync the student's overall payment status
    await syncStudentPaymentStatus(req.params.id);

    if (status === 'Paid' && student.feeCoverage === 'pending_first_month') {
      const currentMonthYear = getCurrentMonthYear();
      const [currentMonth, currentYear] = currentMonthYear.split(' ');
      if (month === currentMonth && Number(year) === Number(currentYear)) {
        student.feeCoverage = 'first_month';
        await student.save();
      }
    }

    res.json({ success: true, fee });
  } catch (error) {
    console.error('Upsert Student Fee Error:', error);
    res.status(500).json({ success: false, error: 'Failed to update fee record' });
  }
};

/**
 * GET /api/enrollment/fees/overview
 * Get revenue summary across all fee records (for admin dashboard)
 */
exports.getFeesOverview = async (req, res) => {
  try {
    const now = new Date();
    const currentMonth = now.toLocaleString('en-IN', { month: 'long' });
    const currentYear = now.getFullYear();

    // Auto-bill any active student missing a record for the current month
    try {
      await ensureMonthlyFeeRecords({ month: currentMonth, year: currentYear });
    } catch (billErr) {
      console.warn('⚠️ Auto-billing skipped for overview:', billErr.message);
    }

    // Paused students are excluded from fee tracking entirely
    const pausedStudents = await Student.find({
      $or: [{ status: 'paused' }, { enrollmentStatus: 'paused' }]
    }).select('_id').lean();
    const pausedIds = pausedStudents.map((s) => s._id);
    const notPaused = pausedIds.length ? { studentId: { $nin: pausedIds } } : {};

    const [paidFees, pendingFees, monthPaid, monthPending, monthRevenue, monthPendingAmt] = await Promise.all([
      // All-time paid
      FeeRecord.aggregate([
        { $match: { status: 'Paid' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
      ]),
      // All-time pending (exclude paused students)
      FeeRecord.aggregate([
        { $match: { status: 'Pending', ...notPaused } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }
      ]),
      // Current month paid (exclude paused students)
      FeeRecord.countDocuments({ month: currentMonth, year: currentYear, status: 'Paid', ...notPaused }),
      // Current month pending (exclude paused students)
      FeeRecord.countDocuments({ month: currentMonth, year: currentYear, status: 'Pending', ...notPaused }),
      // Current month revenue (₹ collected)
      FeeRecord.aggregate([
        { $match: { month: currentMonth, year: currentYear, status: 'Paid', ...notPaused } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]),
      // Current month pending amount (₹ yet to collect)
      FeeRecord.aggregate([
        { $match: { month: currentMonth, year: currentYear, status: 'Pending', ...notPaused } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ])
    ]);

    const monthTotal = monthPaid + monthPending;

    res.json({
      success: true,
      paid: { total: paidFees[0]?.total || 0, count: paidFees[0]?.count || 0 },
      pending: { total: pendingFees[0]?.total || 0, count: pendingFees[0]?.count || 0 },
      currentMonth: {
        month: currentMonth,
        year: currentYear,
        totalStudents: monthTotal,
        paid: monthPaid,
        pending: monthPending,
        revenue: monthRevenue[0]?.total || 0,
        pendingAmount: monthPendingAmt[0]?.total || 0,
        collectionRate: monthTotal > 0 ? Math.round((monthPaid / monthTotal) * 100) : 0
      }
    });
  } catch (error) {
    console.error('Get Fees Overview Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch fees overview' });
  }
};

/**
 * GET /api/enrollment/fees/month/:month/:year
 * Get all fee records for a specific month and year
 */
exports.getAllFeesForMonth = async (req, res) => {
  try {
    const { month, year } = req.params;
    // Auto-bill any active student missing a record for this month (self-healing)
    try {
      await ensureMonthlyFeeRecords({ month, year: Number(year) });
    } catch (billErr) {
      console.warn('⚠️ Auto-billing skipped for month:', billErr.message);
    }
    // Only return fee records for active students — paused students are not tracked
    const activeStudents = await Student.find({
      status: 'active',
      enrollmentStatus: { $ne: 'paused' }
    }).select('_id').lean();
    const activeIds = activeStudents.map((s) => s._id);
    const fees = await FeeRecord.find({ month, year: Number(year), studentId: { $in: activeIds } });
    res.json({ success: true, fees });
  } catch (error) {
    console.error('Get All Fees For Month Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch fees for the month' });
  }
};

/**
 * GET /api/enrollment/attendance
 * Get attendance records for a range of dates
 */
exports.getAttendance = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const query = {};
    if (startDate && endDate) {
      query.date = { $gte: startDate, $lte: endDate };
    } else if (startDate) {
      query.date = { $gte: startDate };
    }
    const attendance = await AttendanceRecord.find(query);
    res.json({ success: true, attendance });
  } catch (error) {
    console.error('Get Attendance Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch attendance' });
  }
};

/**
 * POST /api/enrollment/attendance
 * Enhanced: Automatically generates Compensation Tokens for absent students
 * with 30-day expiry
 */
exports.updateAttendance = async (req, res) => {
  try {
    const { records } = req.body;
    if (!Array.isArray(records)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Records array is required' 
      });
    }

    const bulkOps = [];
    const tokensToCreate = [];
    const thirtyDaysFromNow = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    for (const record of records) {
      if (record.status === 'none') {
        bulkOps.push({
          deleteOne: {
            filter: { studentId: record.studentId, date: record.date }
          }
        });
        continue;
      }

      if (record.status === 'A') {
        const CompensationToken = require('../models/CompensationToken.model');
        const existingToken = await CompensationToken.findOne({
          studentId: record.studentId,
          generatedDate: new Date(record.date),
          status: { $in: ['available', 'used'] }
        });

        if (!existingToken) {
          const token = new CompensationToken({
            studentId: record.studentId,
            generatedDate: new Date(record.date),
            status: 'available',
            reason: 'absence',
            expiryDate: thirtyDaysFromNow,
            notes: `Auto-generated from attendance on ${record.date}`
          });
          await token.save();
          tokensToCreate.push(token);
        }
      }

      bulkOps.push({
        updateOne: {
          filter: { studentId: record.studentId, date: record.date },
          update: { 
            $set: { 
              status: record.status,
              compensationTokenGenerated: record.status === 'A' 
            } 
          },
          upsert: true
        }
      });
    }

    if (bulkOps.length > 0) {
      await AttendanceRecord.bulkWrite(bulkOps);
    }
    
    res.json({ 
      success: true, 
      message: 'Attendance updated successfully',
      tokensGenerated: tokensToCreate.length 
    });
  } catch (error) {
    console.error('Update Attendance Error:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to update attendance' 
    });
  }
};

/**
 * GET /api/enrollment/compensations
 * Get compensation records for a range of dates
 */
exports.getCompensations = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const query = {};
    if (startDate && endDate) {
      query.date = { $gte: startDate, $lte: endDate };
    } else if (startDate) {
      query.date = { $gte: startDate };
    }
    const compensations = await CompensationRecord.find(query).populate('studentId', 'childName parentName');
    res.json({ success: true, compensations });
  } catch (error) {
    console.error('Get Compensations Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch compensations' });
  }
};

/**
 * PUT /api/enrollment/compensations/:id
 * Update compensation status (Attended/Missed)
 */
exports.updateCompensationStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const compensation = await CompensationRecord.findByIdAndUpdate(
      req.params.id,
      { status },
      { new: true }
    );
    if (!compensation) return res.status(404).json({ success: false, error: 'Record not found' });
    res.json({ success: true, compensation });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Failed to update compensation status' });
  }
};

/**
 * POST /api/enrollment/compensations/manual
 * Admin: manually book a compensation class on any date (no token required).
 * Batch details are derived from the student's regular or flexi batch.
 */
exports.createManualCompensation = async (req, res) => {
  try {
    const { studentId, date, status } = req.body;

    if (!studentId || !date) {
      return res.status(400).json({
        success: false,
        error: 'studentId and date are required'
      });
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({
        success: false,
        error: 'date must be in YYYY-MM-DD format'
      });
    }

    const student = await Student.findById(studentId)
      .populate('batchId')
      .populate('flexiBatchId');

    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }

    // Derive batch details from flexi or regular batch
    let batchType;
    let dayId;
    let time;

    if (student.isFlexiBatch && student.flexiBatchId) {
      const fb = student.flexiBatchId;
      batchType = fb.classType || 'offline';
      dayId = (fb.schedule || []).map(s => s.day).join('/') || 'flexi';
      time = (fb.schedule && fb.schedule[0]?.time) || '';
    } else if (student.batchId) {
      batchType = student.batchId.type;
      dayId = student.batchId.dayId;
      time = student.batchId.time;
    } else {
      return res.status(400).json({
        success: false,
        error: 'Student has no batch assigned. Assign a batch first.'
      });
    }

    // Prevent duplicate compensation records for the same student + date
    const existing = await CompensationRecord.findOne({ studentId, date });
    if (existing) {
      return res.status(409).json({
        success: false,
        error: `A compensation already exists for this student on ${date}`
      });
    }

    const record = await CompensationRecord.create({
      studentId,
      date,
      batchType,
      dayId,
      time,
      status: ['Booked', 'Attended', 'Missed'].includes(status) ? status : 'Booked',
      manual: true
    });

    res.json({
      success: true,
      data: record,
      message: `Compensation booked manually for ${date}`
    });
  } catch (error) {
    console.error('Create Manual Compensation Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to create manual compensation'
    });
  }
};

/**
 * GET /api/enrollment/compensations/admin
 * Get all compensation records with full details (admin view)
 */
exports.getAllCompensationsAdmin = async (req, res) => {
  try {
    const { startDate, endDate, status, batchType, page = 1, limit = 50 } = req.query;
    const CompensationToken = require('../models/CompensationToken.model');

    let query = {};
    if (startDate && endDate) {
      query.date = { $gte: startDate, $lte: endDate };
    } else if (startDate) {
      query.date = { $gte: startDate };
    }
    if (status) query.status = status;
    if (batchType) query.batchType = batchType;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [records, total] = await Promise.all([
      CompensationRecord.find(query)
        .populate('studentId', 'childName parentName contact1 email enrollmentId')
        .sort({ date: -1, createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit)),
      CompensationRecord.countDocuments(query)
    ]);

    const recordsWithStats = records.map(record => {
      const recordObj = record.toObject();
      return {
        ...recordObj,
        tokenDetails: null
      };
    });

    res.json({
      success: true,
      data: recordsWithStats,
      pagination: {
        total,
        page: parseInt(page),
        pages: Math.ceil(total / parseInt(limit))
      }
    });

  } catch (error) {
    console.error('Get All Compensations Admin Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch compensation records'
    });
  }
};

/**
 * GET /api/enrollment/compensations/stats
 * Get compensation statistics
 */
exports.getCompensationStats = async (req, res) => {
  try {
    const CompensationToken = require('../models/CompensationToken.model');
    const [total, booked, attended, missed, tokenStats] = await Promise.all([
      CompensationRecord.countDocuments(),
      CompensationRecord.countDocuments({ status: 'Booked' }),
      CompensationRecord.countDocuments({ status: 'Attended' }),
      CompensationRecord.countDocuments({ status: 'Missed' }),
      CompensationToken.aggregate([
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 }
          }
        }
      ])
    ]);

    const monthlyTrends = await CompensationRecord.aggregate([
      {
        $group: {
          _id: {
            year: { $year: { $dateFromString: { dateString: '$date' } } },
            month: { $month: { $dateFromString: { dateString: '$date' } } }
          },
          count: { $sum: 1 }
        }
      },
      { $sort: { '_id.year': -1, '_id.month': -1 } },
      { $limit: 6 }
    ]);

    const byBatchType = await CompensationRecord.aggregate([
      {
        $group: {
          _id: '$batchType',
          count: { $sum: 1 },
          attended: {
            $sum: { $cond: [{ $eq: ['$status', 'Attended'] }, 1, 0] }
          }
        }
      }
    ]);

    res.json({
      success: true,
      data: {
        total,
        booked,
        attended,
        missed,
        tokenStats: tokenStats.reduce((acc, curr) => {
          acc[curr._id] = curr.count;
          return acc;
        }, {}),
        monthlyTrends: monthlyTrends.map(t => ({
          month: `${t._id.month}/${t._id.year}`,
          count: t.count
        })),
        byBatchType: byBatchType.map(b => ({
          type: b._id || 'unknown',
          total: b.count,
          attended: b.attended,
          rate: b.count > 0 ? Math.round((b.attended / b.count) * 100) : 0
        }))
      }
    });

  } catch (error) {
    console.error('Get Compensation Stats Error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch compensation statistics'
    });
  }
};

/**
 * PUT /api/enrollment/students/:id/level
 * Admin-only: Update a student's current level
 */
exports.updateStudentLevel = async (req, res) => {
  try {
    const { id } = req.params;
    const { level } = req.body;

    if (!level || level < 1 || level > 12) {
      return res.status(400).json({ 
        success: false, 
        error: 'Valid level (1-12) is required.' 
      });
    }

    const student = await Student.findById(id);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }

    if (student.currentLevel === level) {
      return res.json({ success: true, message: 'Student is already at this level', student });
    }

    student.currentLevel = level;
    student.levelHistory.push({ level, completedDate: new Date() });
    await student.save();

    res.json({ 
      success: true, 
      message: `Level updated to ${level} for ${student.childName}`,
      student 
    });
  } catch (error) {
    console.error('Update Student Level Error:', error);
    res.status(500).json({ success: false, error: 'Failed to update student level' });
  }
};