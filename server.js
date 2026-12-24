const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const dotenv = require('dotenv');
const path = require('path');
const helmet = require('helmet');
const morgan = require('morgan');
 
// Load environment variables
dotenv.config();
console.log('DEBUG: Mongo URI loaded:', process.env.MONGO_URI ? 'YES (First 20 chars: ' + process.env.MONGO_URI.substring(0, 20) + '...)' : 'NO (Undefined)');
   
// Import routes
const registrationRoutes = require("./routes/registration.routes");
const specialCourseRoutes = require("./routes/specialCourse.routes");
const freeWorkshopRoutes = require("./routes/freeWorkshop.routes");
const enrollmentRoutes = require("./routes/enrollment.routes");
const authRoutes = require("./routes/auth.routes");
const batchRoutes = require('./routes/batch.routes');
const waitlistRoutes = require('./routes/waitlist.routes');
const birthdayRoutes = require('./routes/birthday.routes');
const portalRoutes = require('./routes/portal.routes');
const studentRoutes = require('./routes/student.routes');
const migrationRoutes = require('./routes/migrationRoutes');
const feePaymentRoutes = require('./routes/feePayment.routes');
const galleryRoutes = require('./routes/gallery.routes');
const compensationRequestRoutes = require('./routes/compensationRequest.routes');
const categoryRoutes = require('./routes/category.routes');
const workshopRoutes = require('./routes/workshop.routes');
const blogRoutes = require('./routes/blog.routes');
const flexiBatchRoutes = require('./routes/flexiBatch.routes');
const productRoutes = require('./routes/product.routes');
const deliveryRoutes = require('./routes/delivery.routes');
const shopAuthRoutes = require('./routes/shopAuth.routes');
const shopRoutes = require('./routes/shop.routes');
const webhookRoutes = require('./routes/webhook.routes');

const app = express();

// The app runs behind one reverse proxy; needed for real client
// IPs in the login rate limiter.
app.set('trust proxy', 1);
             
// Initialize cron jobs
require('./services/cron.service');
require('./cron/feeCron');
 
// --- Security Middleware ---
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
})); // Security headers
app.use(morgan('dev')); // Request logging

// --- CORS Configuration ---   
const allowedOrigins = [
  'http://localhost:5173', 
  'http://localhost:3000',
  'http://localhost:3001',
  'https://lilsculpr.com', // Your production domain
  'https://www.lilsculpr.com',
  'http://127.0.0.1:5502',
  'http://127.0.0.1:5500',
  'http://127.0.0.1:5501'
]; 

const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps or curl)
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    // Allow any localhost / 127.0.0.1 origin with any port (Live Server, local dev)
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      callback(null, true);
      return;
    }
    console.warn('CORS blocked origin:', origin);
    callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  optionsSuccessStatus: 200
};
 
// Enable CORS for all routes including preflight.
// When previewing the site from a local file:// page the browser sends
// Origin: "null"; allow that only for requests hitting the local backend.
app.use(function (req, res, next) {
  const options = Object.assign({}, corsOptions);
  if (
    req.headers.origin === 'null' &&
    /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.get('host') || '')
  ) {
    options.origin = 'null';
  }
  cors(options)(req, res, next);
});

// --- Webhook Route (RAZORPAY) ---
// ⚠️ MUST be registered BEFORE the JSON body parsers.
// The webhook verifies Razorpay's HMAC signature against the RAW request body,
// so the body must not be parsed/consumed by express.json() beforehand.
app.use('/api/webhooks', webhookRoutes);
console.log('✅ Webhook route registered before body parser → /api/webhooks/razorpay');

// --- Body Parser Middleware ---
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// --- Serve uploaded student photos ---
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// --- MongoDB Connection with Retry Logic ---
const connectDB = async () => {
  try {
    const dbUri = process.env.ATLAS_URI || process.env.MONGO_URI;
    const maskedUri = dbUri ? dbUri.replace(/\/\/.*@/, '//****:****@') : 'UNDEFINED';
    console.log(`📡 Attempting to connect to: ${maskedUri}`);
    
    if (!dbUri) {
        throw new Error('Database URI is not defined in environment variables (ATLAS_URI or MONGO_URI)');
    }

    await mongoose.connect(dbUri);
    console.log('✅ MongoDB Connected successfully');
    
    // Seed admin user
    const seedAdmin = require('./seed/seedAdmin');
    await seedAdmin();

    // Seed workshops
    const seedWorkshops = require('./seed/seedWorkshops');
    await seedWorkshops();

    // Label older categories as shop or gallery (deletes nothing)
    try {
      const { separateCategories } = require('./scripts/separateCategories');
      const labelled = await separateCategories({ apply: true });
      console.log(`Categories labelled on startup: ${labelled}`);
    } catch (catErr) {
      console.warn('Category labelling skipped:', catErr.message);
    }

    // ═══ AUTO-BILLING: Ensure every active student has a fee record for the current month ═══
    try {
      const { ensureMonthlyFeeRecords } = require('./services/syncFeeStatus.service');
      const now = new Date();
      const month = now.toLocaleString('en-IN', { month: 'long' });
      const year = now.getFullYear();
      const result = await ensureMonthlyFeeRecords({ month, year });
      console.log(`📅 Auto-billing on startup: ${result.created} record(s) created for ${month} ${year}`);
    } catch (billErr) {
      console.warn('⚠️ Startup auto-billing skipped:', billErr.message);
    }

    // Listen to connection events
    mongoose.connection.on('error', (err) => {
      console.error('❌ MongoDB connection error:', err);
    });
    
    mongoose.connection.on('disconnected', () => {
      console.warn('⚠️ MongoDB disconnected');
    });
    
    process.on('SIGINT', async () => {
      await mongoose.connection.close();
      console.log('MongoDB connection closed due to app termination');
      process.exit(0);
    });
     
  } catch (error) {
    console.error('❌ MongoDB connection failed:', error.message);
    console.log('Retrying connection in 5 seconds...');
    setTimeout(connectDB, 5000);
  }
};
 
connectDB();

// --- Test Route ---
app.get('/', (req, res) => {
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        body {
          font-family: Arial, sans-serif;
          display: flex;
          justify-content: center;
          align-items: center;
          height: 100vh;
          background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          margin: 0;
        }
        .container {
          text-align: center;
          background: white;
          padding: 40px;
          border-radius: 20px;
          box-shadow: 0 20px 60px rgba(0,0,0,0.3);
        }
        h2 {
          color: #333;
          margin-bottom: 20px;
        }
        .status {
          color: #27ae60;
          font-weight: bold;
          margin: 10px 0;
        }
        .info {
          background: #f8f9fa;
          padding: 15px;
          border-radius: 10px;
          margin: 20px 0;
          font-family: monospace;
        }
      </style>
    </head>
    <body>
      <div class="container">
        <h2>🎨 Lil Sculpr Clay Academy</h2>
        <div class="status">✅ API is running successfully!</div>
        <div class="info">
          Server Time: ${new Date().toLocaleString('en-IN')}<br>
          Database: ${mongoose.connection.readyState === 1 ? 'Connected' : 'Disconnected'}<br>
          Environment: ${process.env.NODE_ENV || 'development'}
        </div>
        <p>Welcome to the Winter Carnival Workshop Backend API</p>
      </div>
    </body>
    </html>
  `);
});

// --- Health Check Endpoint ---
app.get('/api/health', (req, res) => {
  const health = {
    status: 'OK',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    environment: process.env.NODE_ENV,
    memory: process.memoryUsage()
  };
  res.json(health);
});

// --- API Routes ---   
app.use("/api/auth", authRoutes);
app.use("/api/registrations", registrationRoutes);
app.use("/api/special-course", specialCourseRoutes);
app.use("/api/free-workshop", freeWorkshopRoutes);
app.use("/api/enrollment", enrollmentRoutes);
app.use("/api/portal", portalRoutes);
app.use("/api/batches", batchRoutes);
app.use("/api/waitlist", waitlistRoutes);
app.use("/api/birthdays", birthdayRoutes);
app.use("/api/students", studentRoutes);
app.use("/api/fee-payment", feePaymentRoutes);
app.use("/api/gallery", galleryRoutes);
app.use("/api/compensation-requests", compensationRequestRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/workshops", workshopRoutes);
app.use("/api/blogs", blogRoutes);
app.use("/api/flexi-batches", flexiBatchRoutes);
app.use("/api/products", productRoutes);
app.use("/api/delivery", deliveryRoutes);
app.use("/api/shop/auth", shopAuthRoutes);
app.use("/api/shop", shopRoutes);
app.use("/api", migrationRoutes);

// --- Static File Handling ---
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
  
// --- 404 Not Found Handler ---
app.use((req, res) => {
  res.status(404).json({ 
    success: false,
    error: 'Route not found',
    path: req.originalUrl,
    method: req.method,
    timestamp: new Date().toISOString()
  });
});

// --- Global Error Handler ---
app.use((err, req, res, next) => {
  console.error('🔥 Server Error:', {
    message: err.message,
    stack: err.stack,
    path: req.path,
    method: req.method,
    ip: req.ip
  });
    
  // Handle CORS errors
  if (err.message === 'Not allowed by CORS') {
    return res.status(403).json({ 
      success: false,
      error: 'CORS policy violation',
      message: 'Origin not allowed'
    });
  }

  // Handle multer file size limit (uploads over 2MB)
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      success: false,
      error: 'Photo is too large. Maximum allowed size is 2 MB.',
      message: 'Photo is too large. Maximum allowed size is 2 MB.'
    });
  }

  // Handle multer file type rejection
  if (err.message === 'Only image files are allowed!') {
    return res.status(400).json({
      success: false,
      error: 'Only image files are allowed! Please upload a JPG, PNG, or similar photo.'
    });
  }
  
  // Default error response
  res.status(err.status || 500).json({ 
    success: false,
    error: process.env.NODE_ENV === 'development' ? err.message : 'Something went wrong!',
    ...(process.env.NODE_ENV === 'development' && { stack: err.stack })
  });
});    
   
// --- Graceful Shutdown ---
process.on('SIGTERM', () => {
  console.log('SIGTERM received. Shutting down gracefully...');
  server.close(() => {
    console.log('Server closed');
    mongoose.connection.close(false, () => {
      console.log('MongoDB connection closed'); 
      process.exit(0);
    });
  }); 
});    

// --- Start Server ---
const PORT = process.env.PORT || 5000;
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`
  🚀 Server running on port ${PORT}    
  🌍 Environment: ${process.env.NODE_ENV || 'development'}
  📅 Started at: ${new Date().toLocaleString('en-IN')}
  🔗 Local: http://localhost:${PORT}  
  🔗 Network: http://0.0.0.0:${PORT}
  `);  
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (err) => {
  console.error('🔥 Unhandled Promise Rejection:', err);
  server.close(() => process.exit(1));
});