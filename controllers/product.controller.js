const Product = require('../models/Product.model');
const Category = require('../models/Category.model');
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');

const deleteImageFile = (imageUrl) => {
    if (!imageUrl) return;
    const filename = path.basename(imageUrl);
    const filePath = path.join(__dirname, '../uploads/', filename);
    if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        console.log(`Deleted product image file: ${filePath}`);
    }
};

const populateCategory = { path: 'category', select: 'name icon' };

const parseWeight = (value) => {
    if (value === undefined || value === '' || value === null) return 0;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

const parseWeightUnit = (value) => (String(value || '').toLowerCase() === 'kg' ? 'kg' : 'g');

const formatProduct = (product) => ({
    ...product.toObject(),
    categoryName: product.category?.name || 'Other',
    categoryIcon: product.category?.icon || '📁'
});

// ─── CATEGORY COUNTS ──────────────────────────────────────────────────
async function getCategoryCounts() {
    const categories = await Category.find({ isActive: true, ...Category.typeFilter('shop') });
    const counts = {};
    for (const cat of categories) {
        counts[cat._id.toString()] = await Product.countDocuments({
            category: cat._id,
            isActive: true
        });
    }
    return counts;
}

/**
 * GET /api/products
 * Public: get all active products, optionally filtered by category
 * Supports ?category=<id|name> and ?featured=true
 */
exports.getAllProducts = async (req, res) => {
    try {
        const { category, featured } = req.query;

        let query = { isActive: true };
        if (featured === 'true') query.featured = true;

        if (category && category !== 'all') {
            let categoryId = category;
            if (!mongoose.Types.ObjectId.isValid(category)) {
                const cat = await Category.findOne({
                    name: category,
                    ...Category.typeFilter('shop'),
                    isActive: true
                });
                if (cat) {
                    categoryId = cat._id;
                } else {
                    return res.json({
                        success: true,
                        data: [],
                        categories: await getCategoryCounts()
                    });
                }
            }
            query.category = categoryId;
        }

        const products = await Product.find(query)
            .populate(populateCategory)
            .sort({ displayOrder: 1, featured: -1, createdAt: -1 });

        res.json({
            success: true,
            data: products.map(formatProduct),
            categories: await getCategoryCounts()
        });
    } catch (error) {
        console.error('Get All Products Error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch products'
        });
    }
};

/**
 * GET /api/products/categories
 * Public: get active categories with product counts (for shop filter bar)
 */
exports.getShopCategories = async (req, res) => {
    try {
        const categories = await Category.find({ isActive: true, ...Category.typeFilter('shop') })
            .sort({ displayOrder: 1, name: 1 });

        const categoriesWithCounts = await Promise.all(categories.map(async (cat) => {
            const count = await Product.countDocuments({
                category: cat._id,
                isActive: true
            });
            return {
                ...cat.toObject(),
                productCount: count
            };
        }));

        res.json({
            success: true,
            data: categoriesWithCounts
        });
    } catch (error) {
        console.error('Get Shop Categories Error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch categories'
        });
    }
};

/**
 * GET /api/products/:id
 * Public: get a single active product
 */
exports.getProductById = async (req, res) => {
    try {
        const product = await Product.findOne({
            _id: req.params.id,
            isActive: true
        }).populate(populateCategory);

        if (!product) {
            return res.status(404).json({
                success: false,
                error: 'Product not found'
            });
        }

        res.json({
            success: true,
            data: formatProduct(product)
        });
    } catch (error) {
        console.error('Get Product By ID Error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch product'
        });
    }
};

// ─── ADMIN (Protected) ───────────────────────────────────────────────

/**
 * GET /api/products/admin/all
 * Admin: get all products including inactive
 */
exports.getAllProductsAdmin = async (req, res) => {
    try {
        const products = await Product.find()
            .populate(populateCategory)
            .sort({ displayOrder: 1, createdAt: -1 });

        res.json({
            success: true,
            data: products.map(formatProduct)
        });
    } catch (error) {
        console.error('Get All Products Admin Error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch all products'
        });
    }
};

/**
 * POST /api/products/admin
 * Admin: create a new product (with optional image)
 */
exports.createProduct = async (req, res) => {
    try {
        const {
            name, description, price, oldPrice, category, badge,
            rating, reviews, specs, isActive, inStock, stock, featured, displayOrder,
            weight, weightUnit
        } = req.body;

        if (!name || name.trim() === '') {
            return res.status(400).json({ success: false, error: 'Product name is required' });
        }
        if (price === undefined || isNaN(Number(price))) {
            return res.status(400).json({ success: false, error: 'Valid price is required' });
        }
        if (!category) {
            return res.status(400).json({ success: false, error: 'Category is required' });
        }

        const parsedWeight = parseWeight(weight);
        if (parsedWeight === null) {
            return res.status(400).json({ success: false, error: 'Weight must be 0 or more.' });
        }

        const categoryDoc = await Category.findOne({ _id: category, ...Category.typeFilter('shop') });
        if (!categoryDoc) {
            if (req.file) deleteImageFile(`/uploads/${req.file.filename}`);
            return res.status(400).json({ success: false, error: 'Invalid category. Please select a valid category.' });
        }

        const imageUrl = req.file ? `/uploads/${req.file.filename}` : '';

        let specsArr = [];
        if (specs) {
            try {
                specsArr = typeof specs === 'string' ? JSON.parse(specs) : specs;
            } catch (e) {
                specsArr = [];
            }
            if (!Array.isArray(specsArr)) specsArr = [];
        }

        let slug = (name || '').trim().toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/(^-|-$)+/g, '');

        const product = new Product({
            name: name.trim(),
            slug,
            description: description ? description.trim() : '',
            price: Number(price),
            oldPrice: oldPrice ? Number(oldPrice) : null,
            imageUrl,
            category,
            badge: badge || '',
            rating: rating ? Number(rating) : 4.5,
            reviews: reviews ? Number(reviews) : 0,
            weight: parsedWeight,
            weightUnit: parseWeightUnit(weightUnit),
            specs: specsArr,
            isActive: isActive === 'true' || isActive === true,
            inStock: inStock === 'true' || inStock === true || inStock === undefined,
            stock: stock !== undefined && stock !== '' && stock !== null ? Number(stock) : null,
            featured: featured === 'true' || featured === true,
            displayOrder: displayOrder ? Number(displayOrder) : 0
        });

        await product.save();
        await product.populate(populateCategory);

        res.status(201).json({
            success: true,
            message: 'Product created successfully',
            data: formatProduct(product)
        });
    } catch (error) {
        console.error('Create Product Error:', error);
        if (req.file) deleteImageFile(`/uploads/${req.file.filename}`);
        res.status(500).json({
            success: false,
            error: 'Failed to create product'
        });
    }
};

/**
 * PUT /api/products/admin/:id
 * Admin: update an existing product (optional new image)
 */
exports.updateProduct = async (req, res) => {
    try {
        const { id } = req.params;
        const {
            name, description, price, oldPrice, category, badge,
            rating, reviews, specs, isActive, inStock, stock, featured, displayOrder,
            weight, weightUnit
        } = req.body;

        const existing = await Product.findById(id);
        if (!existing) {
            if (req.file) deleteImageFile(`/uploads/${req.file.filename}`);
            return res.status(404).json({ success: false, error: 'Product not found' });
        }

        const updateData = {};

        if (name !== undefined) updateData.name = name.trim();
        if (description !== undefined) updateData.description = description.trim();
        if (price !== undefined && !isNaN(Number(price))) updateData.price = Number(price);
        if (oldPrice !== undefined) updateData.oldPrice = oldPrice ? Number(oldPrice) : null;
        if (badge !== undefined) updateData.badge = badge;
        if (rating !== undefined) updateData.rating = Number(rating);
        if (reviews !== undefined) updateData.reviews = Number(reviews);
        if (isActive !== undefined) updateData.isActive = isActive === 'true' || isActive === true;
        if (inStock !== undefined) updateData.inStock = inStock === 'true' || inStock === true;
        if (stock !== undefined) updateData.stock = (stock === '' || stock === null) ? null : Number(stock);
        if (weight !== undefined) {
            const parsedWeight = parseWeight(weight);
            if (parsedWeight === null) {
                if (req.file) deleteImageFile(`/uploads/${req.file.filename}`);
                return res.status(400).json({ success: false, error: 'Weight must be 0 or more.' });
            }
            updateData.weight = parsedWeight;
        }
        if (weightUnit !== undefined) updateData.weightUnit = parseWeightUnit(weightUnit);
        if (featured !== undefined) updateData.featured = featured === 'true' || featured === true;
        if (displayOrder !== undefined) updateData.displayOrder = Number(displayOrder);

        if (category) {
            const categoryDoc = await Category.findOne({ _id: category, ...Category.typeFilter('shop') });
            if (!categoryDoc) {
                if (req.file) deleteImageFile(`/uploads/${req.file.filename}`);
                return res.status(400).json({ success: false, error: 'Invalid category. Please select a valid category.' });
            }
            updateData.category = category;
        }

        if (specs !== undefined) {
            let specsArr = specs;
            try {
                specsArr = typeof specs === 'string' ? JSON.parse(specs) : specs;
            } catch (e) {
                specsArr = [];
            }
            if (!Array.isArray(specsArr)) specsArr = [];
            updateData.specs = specsArr;
        }

        if (req.file) {
            deleteImageFile(existing.imageUrl);
            updateData.imageUrl = `/uploads/${req.file.filename}`;
        }

        // Regenerate slug if name changed
        if (updateData.name && updateData.name !== existing.name) {
            updateData.slug = updateData.name.toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/(^-|-$)+/g, '');
        }

        const updated = await Product.findByIdAndUpdate(id, updateData, { new: true, runValidators: true })
            .populate(populateCategory);

        res.json({
            success: true,
            message: 'Product updated successfully',
            data: formatProduct(updated)
        });
    } catch (error) {
        console.error('Update Product Error:', error);
        if (req.file) deleteImageFile(`/uploads/${req.file.filename}`);
        res.status(500).json({
            success: false,
            error: 'Failed to update product'
        });
    }
};

/**
 * DELETE /api/products/admin/:id
 * Admin: delete a product and its image
 */
exports.deleteProduct = async (req, res) => {
    try {
        const { id } = req.params;
        const product = await Product.findById(id);

        if (!product) {
            return res.status(404).json({ success: false, error: 'Product not found' });
        }

        deleteImageFile(product.imageUrl);
        await Product.findByIdAndDelete(id);

        res.json({
            success: true,
            message: 'Product deleted successfully'
        });
    } catch (error) {
        console.error('Delete Product Error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to delete product'
        });
    }
};
