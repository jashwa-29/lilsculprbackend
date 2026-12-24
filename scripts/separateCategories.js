/**
 * Labels categories that have no type as "shop" or "gallery", based on what
 * uses them. Never deletes categories, products or gallery items.
 *
 * server.js runs this on every start. Categories that already have a type are
 * left alone. It can also be run by hand:
 *
 *   node scripts/separateCategories.js            preview only, changes nothing
 *   node scripts/separateCategories.js --apply    save the labels
 */
const mongoose = require('mongoose');
const Category = require('../models/Category.model');
const Product = require('../models/Product.model');
const GalleryItem = require('../models/GalleryItem.model');

const pickType = (products, galleryItems) => {
  if (products > 0 && galleryItems === 0) return 'shop';
  if (galleryItems > 0 && products === 0) return 'gallery';
  return null; // used by both or by neither: a person has to decide
};

async function separateCategories({ apply }) {
  let labelled = 0;
  for (const cat of await Category.find({ type: null }).sort({ name: 1 })) {
    const products = await Product.countDocuments({ category: cat._id });
    const galleryItems = await GalleryItem.countDocuments({ category: cat._id });
    const type = pickType(products, galleryItems);
    console.log(`Category "${cat.name}": ${products} products, ${galleryItems} gallery items -> ${type || 'skipped (used by both or neither, stays in both lists)'}`);
    if (apply && type) {
      await Category.updateOne({ _id: cat._id }, { $set: { type } });
      labelled += 1;
    }
  }

  if (apply) {
    // Replace the old "name is unique" index with "name is unique per list"
    await Category.createIndexes();
    const indexes = await Category.collection.indexes();
    if (indexes.some((i) => i.name === 'name_1')) await Category.collection.dropIndex('name_1');
  }
  return labelled;
}

if (require.main === module) {
  require('dotenv').config();
  const apply = process.argv.includes('--apply');
  (async () => {
    const uri = process.env.ATLAS_URI || process.env.MONGO_URI;
    if (!uri) throw new Error('ATLAS_URI or MONGO_URI is not configured');
    await mongoose.connect(uri, { autoIndex: false });
    console.log(apply ? 'Applying labels' : 'PREVIEW ONLY: run again with --apply to save');
    const labelled = await separateCategories({ apply });
    if (apply) console.log(`Done. ${labelled} labelled.`);
  })()
    .catch((err) => { console.error('Failed:', err.message); process.exitCode = 1; })
    .finally(() => mongoose.disconnect());
}

module.exports = { pickType, separateCategories };
