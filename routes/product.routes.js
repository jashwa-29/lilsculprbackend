const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const productController = require('../controllers/product.controller');
const { protect } = require('../middleware/auth.middleware');

// --- Multer Configuration for Product Images ---
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadDir = 'uploads/';
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
        const ext = path.extname(file.originalname);
        cb(null, 'product-' + uniqueSuffix + ext);
    }
});

const fileFilter = (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
        cb(null, true);
    } else {
        cb(new Error('Only image files are allowed!'), false);
    }
};

const upload = multer({
    storage: storage,
    fileFilter: fileFilter,
    limits: {
        fileSize: 5 * 1024 * 1024
    }
});

// --- Routes ---

// Public routes (no authentication)
router.get('/', productController.getAllProducts);
router.get('/categories', productController.getShopCategories);
router.get('/:id', productController.getProductById);

// Admin routes (require authentication)
router.use(protect);

router.get('/admin/all', productController.getAllProductsAdmin);
router.post('/admin', upload.single('image'), productController.createProduct);
router.put('/admin/:id', upload.single('image'), productController.updateProduct);
router.delete('/admin/:id', productController.deleteProduct);

module.exports = router;
