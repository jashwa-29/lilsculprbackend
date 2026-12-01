const Cart = require('../models/Cart.model');
const Product = require('../models/Product.model');

const getCartWithProducts = async (cart) => {
  if (!cart) return { items: [], subtotal: 0 };
  const populated = await cart.populate('items.product');
  const items = populated.items
    .filter(i => i.product && i.product.isActive)
    .map(i => {
      const p = i.product;
      const price = i.price || p.price;
      return {
        _id: i._id,
        product: {
          _id: p._id,
          name: p.name,
          slug: p.slug,
          imageUrl: p.imageUrl,
          price: p.price,
          inStock: p.inStock,
          stock: p.stock,
          weight: p.weight,
          weightUnit: p.weightUnit,
        },
        quantity: i.quantity,
        price,
        total: price * i.quantity
      };
    });
  const subtotal = items.reduce((sum, i) => sum + i.total, 0);
  return { items, subtotal };
};

/**
 * GET /api/shop/cart
 */
exports.getCart = async (req, res) => {
  try {
    let cart = await Cart.findOne({ customer: req.customer._id });
    if (!cart) cart = await Cart.create({ customer: req.customer._id, items: [] });
    const data = await getCartWithProducts(cart);
    res.json({ success: true, ...data });
  } catch (error) {
    console.error('Get Cart Error:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch cart.' });
  }
};

/**
 * POST /api/shop/cart/add
 */
exports.addToCart = async (req, res) => {
  try {
    const { productId, quantity = 1 } = req.body;
    if (!productId) {
      return res.status(400).json({ success: false, error: 'Product ID is required.' });
    }

    const product = await Product.findOne({ _id: productId, isActive: true });
    if (!product) {
      return res.status(404).json({ success: false, error: 'Product not found or unavailable.' });
    }

    if (product.inStock === false) {
      return res.status(400).json({ success: false, error: 'This product is out of stock.' });
    }

    if (product.stock !== null && product.stock !== undefined && product.stock < 1) {
      return res.status(400).json({ success: false, error: 'This product is out of stock.' });
    }

    let cart = await Cart.findOne({ customer: req.customer._id });
    if (!cart) cart = new Cart({ customer: req.customer._id, items: [] });

    const existing = cart.items.find(i => i.product.toString() === productId);
    const qtyToAdd = Math.max(1, parseInt(quantity) || 1);

    if (existing) {
      const newQty = existing.quantity + qtyToAdd;
      if (product.stock !== null && product.stock !== undefined && newQty > product.stock) {
        return res.status(400).json({ success: false, error: `Only ${product.stock} items available in stock.` });
      }
      existing.quantity = newQty;
    } else {
      if (product.stock !== null && product.stock !== undefined && qtyToAdd > product.stock) {
        return res.status(400).json({ success: false, error: `Only ${product.stock} items available in stock.` });
      }
      cart.items.push({ product: productId, quantity: qtyToAdd, price: product.price });
    }

    await cart.save();
    const data = await getCartWithProducts(cart);
    res.json({ success: true, message: 'Added to cart.', ...data });
  } catch (error) {
    console.error('Add To Cart Error:', error);
    res.status(500).json({ success: false, error: 'Failed to add item to cart.' });
  }
};

/**
 * PUT /api/shop/cart/update
 */
exports.updateCartItem = async (req, res) => {
  try {
    const { itemId, quantity } = req.body;
    if (!itemId || quantity === undefined) {
      return res.status(400).json({ success: false, error: 'Item ID and quantity are required.' });
    }

    let cart = await Cart.findOne({ customer: req.customer._id }).populate('items.product');
    if (!cart) return res.status(404).json({ success: false, error: 'Cart not found.' });

    const item = cart.items.id(itemId);
    if (!item) return res.status(404).json({ success: false, error: 'Cart item not found.' });

    const product = item.product;
    const qty = parseInt(quantity);

    if (qty <= 0) {
      item.deleteOne();
    } else {
      if (product && product.inStock === false) {
        return res.status(400).json({ success: false, error: 'This product is out of stock.' });
      }
      if (product && product.stock !== null && product.stock !== undefined && qty > product.stock) {
        return res.status(400).json({ success: false, error: `Only ${product.stock} items available in stock.` });
      }
      item.quantity = qty;
    }

    await cart.save();
    const data = await getCartWithProducts(cart);
    res.json({ success: true, message: 'Cart updated.', ...data });
  } catch (error) {
    console.error('Update Cart Error:', error);
    res.status(500).json({ success: false, error: 'Failed to update cart.' });
  }
};

/**
 * DELETE /api/shop/cart/remove/:itemId
 */
exports.removeCartItem = async (req, res) => {
  try {
    let cart = await Cart.findOne({ customer: req.customer._id });
    if (!cart) return res.status(404).json({ success: false, error: 'Cart not found.' });

    const item = cart.items.id(req.params.itemId);
    if (!item) return res.status(404).json({ success: false, error: 'Cart item not found.' });

    item.deleteOne();
    await cart.save();
    const data = await getCartWithProducts(cart);
    res.json({ success: true, message: 'Item removed from cart.', ...data });
  } catch (error) {
    console.error('Remove Cart Item Error:', error);
    res.status(500).json({ success: false, error: 'Failed to remove item.' });
  }
};

/**
 * DELETE /api/shop/cart/clear
 */
exports.clearCart = async (req, res) => {
  try {
    let cart = await Cart.findOne({ customer: req.customer._id });
    if (!cart) return res.json({ success: true, items: [], subtotal: 0 });
    cart.items = [];
    await cart.save();
    res.json({ success: true, message: 'Cart cleared.', items: [], subtotal: 0 });
  } catch (error) {
    console.error('Clear Cart Error:', error);
    res.status(500).json({ success: false, error: 'Failed to clear cart.' });
  }
};
