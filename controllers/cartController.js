const Cart = require('../models/Cart');
const fs = require('fs');
const path = require('path');
const Product = require('../models/Product');
const BestSeller = require('../models/bestSeller');
const Loved = require('../models/loved');
const FeaturedProduct = require('../models/FeaturedProduct');

const clog = (msg, data) =>
  console.log(`[CART] ${new Date().toISOString()} ${msg}`, data ? JSON.stringify(data) : '');

// Helper function to get products from shop.json
const getProducts = () => {
  try {
    const productsPath = path.join(__dirname, '../data/shop.json');
    const productsData = fs.readFileSync(productsPath, 'utf8');
    return JSON.parse(productsData);
  } catch (error) {
    console.error('Error reading shop.json:', error);
    return [];
  }
};

// Helper function to find product across all collections
const findProductById = async (productId) => {
  let product = await Product.findById(productId);
  if (product) return product;

  product = await BestSeller.findById(productId);
  if (product) return product;

  product = await Loved.findById(productId);
  if (product) return product;

  product = await FeaturedProduct.findById(productId);
  if (product) return product;

  return null;
};

// Marks "user was just active in this cart" so the 30-min reminder timer restarts
const markCartActive = (cart) => {
  cart.lastActivityAt = new Date();
  cart.reminderSent = false;
};

// Get user's cart
const getCart = async (req, res) => {
  try {
    const userId = req.query.email;
    if (!userId) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }
    let cart = await Cart.findOne({ userId });
    if (!cart) {
      cart = new Cart({ userId, items: [] });
      await cart.save();
    }

    // Opening the cart counts as activity (restarts the reminder timer)
    if (cart.items.length) {
      await Cart.updateOne(
        { _id: cart._id },
        { $set: { lastActivityAt: new Date(), reminderSent: false } },
        { timestamps: false }
      );
    }
    clog('get cart', { email: userId, items: cart.items.length });

    // Fetch latest codAvailable for each item
    const itemsWithCod = await Promise.all(
      cart.items.map(async (item) => {
        const product = await findProductById(item.productId);
        return {
          ...item.toObject(),
          codAvailable: product ? product.codAvailable : undefined
        };
      })
    );

    res.json({
      success: true,
      items: itemsWithCod,
      totalItems: itemsWithCod.reduce((sum, item) => sum + item.quantity, 0),
      totalPrice: itemsWithCod.reduce((sum, item) => sum + (item.price * item.quantity), 0)
    });
  } catch (error) {
    console.error('Error getting cart:', error);
    res.status(500).json({ success: false, message: 'Failed to get cart' });
  }
};

// Add item to cart
const addToCart = async (req, res) => {
  try {
    const userId = req.body.email;
    if (!userId) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }
    const { productId, quantity = 1 } = req.body;

    const product = await findProductById(productId);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    let cart = await Cart.findOne({ userId });
    if (!cart) {
      cart = new Cart({ userId, items: [] });
    }

    const existingItemIndex = cart.items.findIndex(item =>
      item.productId.toString() === productId.toString()
    );

    if (existingItemIndex > -1) {
      cart.items[existingItemIndex].quantity += quantity;
    } else {
      cart.items.push({
        productId: productId.toString(),
        quantity,
        price: product.price,
        name: product.name,
        image: product.image,
        images: product.images || [],
        category: product.category
      });
    }

    markCartActive(cart);
    await cart.save();
    clog('add to cart ✔ reminder timer restarted', {
      email: userId, productId, name: product.name, qty: quantity, items: cart.items.length
    });

    res.json({
      success: true,
      message: 'Item added to cart',
      items: cart.items,
      totalItems: cart.items.reduce((sum, item) => sum + item.quantity, 0),
      totalPrice: cart.items.reduce((sum, item) => sum + (item.price * item.quantity), 0)
    });
  } catch (error) {
    console.error('Error adding to cart:', error);
    res.status(500).json({ success: false, message: 'Failed to add item to cart' });
  }
};

// Update item quantity
const updateQuantity = async (req, res) => {
  try {
    const userId = req.body.email;
    if (!userId) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }
    const { productId, quantity } = req.body;
    if (quantity < 1) {
      return res.status(400).json({ success: false, message: 'Quantity must be at least 1' });
    }

    const product = await findProductById(productId);
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }

    const cart = await Cart.findOne({ userId });
    if (!cart) {
      return res.status(404).json({ success: false, message: 'Cart not found' });
    }
    const itemIndex = cart.items.findIndex(item =>
      item.productId.toString() === productId.toString()
    );
    if (itemIndex === -1) {
      return res.status(404).json({ success: false, message: 'Item not found in cart' });
    }
    cart.items[itemIndex].quantity = quantity;

    markCartActive(cart);
    await cart.save();
    clog('update quantity ✔ reminder timer restarted', { email: userId, productId, qty: quantity });

    res.json({
      success: true,
      message: 'Cart updated',
      items: cart.items,
      totalItems: cart.items.reduce((sum, item) => sum + item.quantity, 0),
      totalPrice: cart.items.reduce((sum, item) => sum + (item.price * item.quantity), 0)
    });
  } catch (error) {
    console.error('Error updating cart:', error);
    res.status(500).json({ success: false, message: 'Failed to update cart' });
  }
};

// Remove item from cart
const removeFromCart = async (req, res) => {
  try {
    const userId = req.body.email;
    if (!userId) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }
    const { productId } = req.params;
    const cart = await Cart.findOne({ userId });
    if (!cart) {
      return res.status(404).json({ success: false, message: 'Cart not found' });
    }
    cart.items = cart.items.filter(item =>
      item.productId.toString() !== productId.toString()
    );

    markCartActive(cart);
    await cart.save();
    clog('remove from cart ✔', { email: userId, productId, itemsLeft: cart.items.length });

    res.json({
      success: true,
      message: 'Item removed from cart',
      items: cart.items,
      totalItems: cart.items.reduce((sum, item) => sum + item.quantity, 0),
      totalPrice: cart.items.reduce((sum, item) => sum + (item.price * item.quantity), 0)
    });
  } catch (error) {
    console.error('Error removing from cart:', error);
    res.status(500).json({ success: false, message: 'Failed to remove item from cart' });
  }
};

// Clear cart
const clearCart = async (req, res) => {
  try {
    const userId = req.body.email;
    if (!userId) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }
    const cart = await Cart.findOne({ userId });
    if (!cart) {
      return res.status(404).json({ success: false, message: 'Cart not found' });
    }
    cart.items = [];
    markCartActive(cart);
    await cart.save();
    clog('clear cart ✔', { email: userId });

    res.json({
      success: true,
      message: 'Cart cleared',
      items: [],
      totalItems: 0,
      totalPrice: 0
    });
  } catch (error) {
    console.error('Error clearing cart:', error);
    res.status(500).json({ success: false, message: 'Failed to clear cart' });
  }
};

module.exports = {
  getCart,
  addToCart,
  updateQuantity,
  removeFromCart,
  clearCart
};