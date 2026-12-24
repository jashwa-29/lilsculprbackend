// ==================================================================
// Blog Detail Page Generator + FTP Publisher
// ------------------------------------------------------------------
// When a blog is created (or updated) through the admin panel, this
// service:
//   1. Generates a full static HTML detail page (design identical to
//      why-clay-modelling-is-important-for-kids.html etc.)
//   2. Uploads it to the live website via FTP (FTP_* env vars,
//      reusing the same publisher as the workshop generator)
// ==================================================================

const { getFtpConfig, uploadToFTP } = require('./workshopPageGenerator.service');

// ==================== HELPERS ====================

const escapeHtml = (str) => String(str || '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const slugify = (str) => String(str || '')
  .trim()
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '');

const normalizeBlog = (blog) => {
  const b = typeof blog.toObject === 'function' ? blog.toObject() : { ...blog };
  const title = String(b.title || '').trim() || 'Blog Post';
  const slug = slugify(b.slug) || slugify(title) || 'blog-post';
  const excerpt = String(b.excerpt || '').trim();
  const coverImage = String(b.coverImage || '').trim();
  const author = String(b.author || 'Lil Sculpr Team').trim();
  const authorRole = String(b.authorRole || '').trim();
  const category = String(b.category || '').trim();
  const tags = Array.isArray(b.tags) ? b.tags.filter(Boolean) : [];
  const blocks = Array.isArray(b.blocks) ? b.blocks : [];
  const metaTitle = String(b.metaTitle || `${title} | Lil Sculpr`).trim();
  const metaDescription = String(
    b.metaDescription ||
    excerpt ||
    'Read the latest clay art tips, news and stories from Lil Sculpr Clay Academy.'
  ).trim();
  const pageUrl = String(b.pageUrl || `${slug}.html`).trim();
  const publishedAt = b.publishedAt ? new Date(b.publishedAt) : new Date();

  // Design defaults mirror the model defaults so old records render fine
  const d = b.design || {};
  const design = {
    cardStyle: d.cardStyle || 'default',
    themeColor: d.themeColor || '#9c29b2',
    backgroundColor: d.backgroundColor || '#ffffff',
    textColor: d.textColor || '#4A3C31',
    excerptColor: d.excerptColor || '#5A5A5A',
    metaColor: d.metaColor || '#9c29b2',
    buttonColor: d.buttonColor || '#9c29b2',
    buttonTextColor: d.buttonTextColor || '#ffffff',
    buttonText: d.buttonText || 'Read More',
    buttonStyle: d.buttonStyle || 'solid',
    borderRadius: Number(d.borderRadius ?? 20),
    cardPadding: Number(d.cardPadding ?? 30),
    shadow: d.shadow !== false,
    hoverEffect: d.hoverEffect || 'lift',
    imageHeight: Number(d.imageHeight ?? 240),
    showImage: d.showImage !== false,
    showDate: d.showDate !== false,
    showAuthor: d.showAuthor !== false,
    showCategory: d.showCategory !== false,
    showBadge: !!d.showBadge,
    badgeText: d.badgeText || 'New',
    badgeColor: d.badgeColor || '#f59e0b',
    badgeTextColor: d.badgeTextColor || '#ffffff'
  };

  return {
    title, slug, excerpt, coverImage, author, authorRole, category, tags,
    blocks, metaTitle, metaDescription, pageUrl, publishedAt, design
  };
};

// Reading time from the actual words in the article (about 200 words a minute)
const readMinutes = (blocks) => {
  const words = (Array.isArray(blocks) ? blocks : [])
    .flatMap((b) => [
      b.text, ...(b.items || []), ...(b.takeawayItems || []),
      ...(b.benefitCards || []).flatMap((c) => [c.title, c.text])
    ])
    .join(' ').split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words / 200));
};

const formatDate = (date) =>
  date.toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric' });

// ==================== BLOCK RENDERERS ====================

const renderParagraph = (block, design) => {
  const styles = [
    `text-align:${block.align || 'left'}`,
    block.color ? `color:${block.color}` : '',
    block.fontSize ? `font-size:${block.fontSize}px` : '',
    block.bold ? 'font-weight:700' : '',
    block.italic ? 'font-style:italic' : ''
  ].filter(Boolean).join(';');
  const attr = styles ? ` style="${escapeHtml(styles)}"` : '';
  // A blank line starts a new paragraph, a single line break stays a line break
  return String(block.text || '').split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean)
    .map((t) => `<p${attr}>${escapeHtml(t).replace(/\r?\n/g, '<br>')}</p>`)
    .join('\n');
};

const renderHeading = (block, design) => {
  const tag = ['h2', 'h3', 'h4'].includes(block.level) ? block.level : 'h2';
  const styles = [
    `text-align:${block.align || 'left'}`,
    block.color ? `color:${block.color}` : '',
    block.fontSize ? `font-size:${block.fontSize}px` : ''
  ].filter(Boolean).join(';');
  return `<${tag} class="blog-block-heading"${styles ? ` style="${styles}"` : ''}>${escapeHtml(block.text)}</${tag}>`;
};

const renderList = (block, design) => {
  const tag = block.ordered ? 'ol' : 'ul';
  const items = (block.items || []).map((i) => `<li>${escapeHtml(i)}</li>`).join('');

  // Plain / dot lists render exactly like the reference page (bare <ul>/<ol>);
  // check & arrow render as an accented box for extra emphasis.
  if (block.listStyle === 'check' || block.listStyle === 'arrow') {
    const markerClass = block.listStyle === 'check' ? 'blog-list-check' : 'blog-list-arrow';
    const color = block.color || design.themeColor;
    return `<div class="blog-inner-list ${markerClass}" style="--list-accent:${color}">
                  <${tag}>
                    ${items}
                  </${tag}>
                </div>`;
  }
  return `<${tag}>
                  ${items}
                </${tag}>`;
};

const renderQuote = (block, design) => `
                <blockquote class="block-quote">
                  <p>${escapeHtml(block.text)}</p>
                  ${block.author ? `<cite>${escapeHtml(block.author)}</cite>` : ''}
                </blockquote>`;

const renderImage = (block) => {
  if (!block.url) return '';
  const widthMap = { full: '100%', wide: '85%', medium: '65%', small: '45%' };
  const w = widthMap[block.width] || '100%';
  return `<figure class="blog-figure" style="text-align:center">
                  <img src="${escapeHtml(block.url)}" alt="${escapeHtml(block.caption || 'Lil Sculpr blog image')}" style="width:${w}${block.rounded ? ';border-radius:16px' : ''}" loading="lazy" />
                  ${block.caption ? `<figcaption style="font-size:0.85rem;color:#8a94a6;margin-top:10px">${escapeHtml(block.caption)}</figcaption>` : ''}
                </figure>`;
};

const renderDivider = () => `<hr class="blog-divider" />`;

const renderKeyTakeaways = (block) => {
  const items = (block.takeawayItems || []).map(i => `<li>${escapeHtml(i)}</li>`).join('');
  return `
              <div class="key-takeaways-box">
                <div class="key-takeaways-title">
                  <i class="fas fa-lightbulb" style="color:#ff6b00;"></i> Key Takeaways from This Article
                </div>
                <ul class="key-takeaways-list">
                  ${items}
                </ul>
              </div>`;
};

const renderBenefitGrid = (block) => {
  const cards = (block.benefitCards || []).map(card => `
                <div class="benefit-card">
                  <div class="benefit-icon"><i class="${escapeHtml(card.icon || 'fas fa-check')}"></i></div>
                  <h4>${escapeHtml(card.title)}</h4>
                  <p>${escapeHtml(card.text)}</p>
                </div>`).join('');
  return `
              <div class="benefit-grid">
${cards}
              </div>`;
};

const renderBlock = (block, design) => {
  switch (block.type) {
    case 'heading': return renderHeading(block, design);
    case 'list': return renderList(block, design);
    case 'quote': return renderQuote(block, design);
    case 'image': return renderImage(block);
    case 'divider': return renderDivider();
    case 'key-takeaways': return renderKeyTakeaways(block);
    case 'benefit-grid': return renderBenefitGrid(block);
    case 'paragraph':
    default: return renderParagraph(block, design);
  }
};

// ==================== CSS ====================

const pageStyles = (design) => `
    .blog-detail-hero {
      position: relative;
      background: linear-gradient(180deg, #f7faff 0%, #ffffff 100%);
      padding: 150px 0 50px;
      overflow: hidden;
    }
    .blog-detail-hero::before {
      content: ''; position: absolute; top: -60px; right: -60px;
      width: 380px; height: 380px; border-radius: 50%;
      background: rgba(3, 67, 149, 0.04);
      animation: heroBlob1 12s ease-in-out infinite; pointer-events: none;
    }
    .blog-detail-hero::after {
      content: ''; position: absolute; bottom: -40px; left: -40px;
      width: 300px; height: 300px; border-radius: 50%;
      background: rgba(255, 107, 0, 0.04);
      animation: heroBlob2 14s ease-in-out infinite; pointer-events: none;
    }
    .article-meta-bar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: center;
      gap: 16px 28px; margin-top: 24px; padding: 14px 24px;
      background: #ffffff; border-radius: 50px;
      box-shadow: 0 4px 20px rgba(3, 67, 149, 0.06);
      width: fit-content; margin-left: auto; margin-right: auto;
    }
    .article-meta-item {
      display: flex; align-items: center; gap: 8px;
      font-family: 'Catamaran', sans-serif; font-size: 13.5px; font-weight: 600; color: #555;
    }
    .article-meta-item i { color: #034395; font-size: 13px; }
    .meta-avatar { width: 30px; height: 30px; border-radius: 50%; object-fit: cover; border: 2px solid #ccdaf5; }

    .article-featured-img-wrap {
      position: relative; border-radius: 24px; overflow: hidden;
      box-shadow: 0 12px 36px rgba(3, 67, 149, 0.12); margin-bottom: 36px;
    }
    .article-featured-img-wrap img {
      width: 100%; height: auto; max-height: 480px; object-fit: cover; display: block;
      transition: transform 0.6s ease;
    }
    .article-featured-img-wrap:hover img { transform: scale(1.03); }

    .key-takeaways-box {
      background: linear-gradient(135deg, #e8f0fb 0%, #f4f8fe 100%);
      border-left: 4px solid #034395; border-radius: 18px;
      padding: 26px 30px; margin-bottom: 36px;
      box-shadow: 0 4px 20px rgba(3, 67, 149, 0.05);
    }
    .key-takeaways-title {
      font-family: 'Baloo 2', cursive; font-size: 20px; font-weight: 800; color: #034395;
      margin-bottom: 14px; display: flex; align-items: center; gap: 10px;
    }
    .key-takeaways-list { list-style: none; padding: 0; margin: 0; }
    .key-takeaways-list li {
      position: relative; padding-left: 28px; margin-bottom: 10px;
      font-family: 'Catamaran', sans-serif; font-size: 15.5px; color: #333; line-height: 1.6;
    }
    .key-takeaways-list li::before {
      content: '\\f058'; font-family: 'Font Awesome 6 Pro'; font-weight: 900;
      position: absolute; left: 0; top: 2px; color: #ff6b00; font-size: 16px;
    }

    .article-body-content p {
      font-family: 'Catamaran', sans-serif; font-size: 17px; color: #444; line-height: 1.8; margin-bottom: 22px;
    }
    .article-body-content h2 {
      font-family: 'Baloo 2', cursive; font-size: 28px; font-weight: 800; color: #1a1a2e;
      margin: 36px 0 16px; line-height: 1.3;
    }
    .article-body-content h3 {
      font-family: 'Baloo 2', cursive; font-size: 22px; font-weight: 700; color: #034395;
      margin: 28px 0 14px; line-height: 1.35;
    }

    .article-body-content h4 {
      font-family: 'Baloo 2', cursive; font-size: 19px; font-weight: 700; color: #1a1a2e;
      margin: 24px 0 12px; line-height: 1.4;
    }
    .article-body-content > ul, .article-body-content > ol { margin: 0 0 24px; padding-left: 24px; }
    .article-body-content > ul { list-style: disc; }
    .article-body-content > ol { list-style: decimal; }
    .article-body-content > ul li, .article-body-content > ol li, .blog-inner-list li {
      font-family: 'Catamaran', sans-serif; font-size: 17px; color: #444; line-height: 1.7; margin-bottom: 8px;
    }
    /* Longer selectors on purpose: style.css has older .blog-inner-list rules */
    .article-body-content .blog-inner-list {
      background: #f7faff; border-left: 4px solid var(--list-accent, #034395); border-radius: 18px;
      padding: 22px 26px; margin: 0 0 28px;
    }
    .article-body-content .blog-inner-list ul { list-style: none; padding: 0; margin: 0; }
    .article-body-content .blog-inner-list li { position: relative; padding-left: 36px; margin-bottom: 10px; font-size: 17px; color: #444; }
    .article-body-content .blog-inner-list li:last-child { margin-bottom: 0; }
    .article-body-content .blog-inner-list li::before {
      position: absolute; left: 0; top: 3px; width: 24px; height: 24px; line-height: 24px;
      border-radius: 50%; text-align: center; color: #fff; background: var(--list-accent, #034395);
      font-family: 'Font Awesome 6 Pro'; font-weight: 900; font-size: 12px;
    }
    .article-body-content .blog-list-check li::before { content: '\\f00c'; }
    .article-body-content .blog-list-arrow li::before { content: '\\f061'; }
    .article-body-content .blog-inner-list ol { list-style: none; padding: 0; margin: 0; counter-reset: blog-item; }
    .article-body-content .blog-inner-list ol li { counter-increment: blog-item; }
    .article-body-content .blog-inner-list ol li::before { content: counter(blog-item); }
    .blog-figure { margin: 32px 0; }
    .blog-figure img { max-width: 100%; height: auto; }
    .article-body-content hr.blog-divider {
      border: 0; height: 2px; margin: 36px 0; opacity: 1;
      background: linear-gradient(90deg, transparent, #ff6b00, transparent) !important;
    }

    .benefit-grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 20px; margin: 32px 0;
    }
    .benefit-card {
      display: block;
      background: #ffffff; border: 1px solid #eef2f8; border-radius: 18px; padding: 22px;
      box-shadow: 0 4px 16px rgba(3, 67, 149, 0.05); transition: transform 0.3s ease, box-shadow 0.3s ease;
    }
    .benefit-card:hover { transform: translateY(-5px); box-shadow: 0 12px 28px rgba(3, 67, 149, 0.12); }
    .benefit-icon {
      width: 46px; height: 46px; border-radius: 12px; background: #e8f0fb; color: #034395;
      display: flex; align-items: center; justify-content: center; font-size: 20px; margin-bottom: 14px;
    }
    .benefit-card:nth-child(even) .benefit-icon { background: #fff3e8; color: #ff6b00; }
    .benefit-card h4 { font-family: 'Baloo 2', cursive; font-size: 18px; font-weight: 800; color: #1a1a2e; margin-bottom: 6px; }
    .benefit-card p { font-family: 'Catamaran', sans-serif; font-size: 14px; color: #666; line-height: 1.55; margin: 0; }

    .article-quote, .block-quote {
      background: linear-gradient(135deg, #fff3e8 0%, #fffaf5 100%);
      border-left: 4px solid #ff6b00; border-radius: 18px; padding: 26px 30px;
      margin: 32px 0; position: relative;
    }
    .article-quote p, .block-quote p {
      font-family: 'Baloo 2', cursive; font-size: 19px; font-weight: 700; color: #222;
      line-height: 1.6; margin: 0 0 10px; font-style: italic;
    }
    .article-quote cite, .block-quote cite {
      font-family: 'Catamaran', sans-serif; font-size: 13.5px; font-weight: 700; color: #ff6b00; font-style: normal;
    }

    .tags-share-bar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px;
      padding: 20px 0; border-top: 1px solid #eee; border-bottom: 1px solid #eee; margin: 40px 0;
    }
    .tag-pill {
      display: inline-block; background: #f0f4fa; color: #034395; font-family: 'Catamaran', sans-serif;
      font-size: 13px; font-weight: 600; padding: 5px 14px; border-radius: 30px; text-decoration: none; margin-right: 6px;
      transition: background 0.2s, color 0.2s;
    }
    .tag-pill:hover { background: #034395; color: #fff; }
    .share-btn {
      width: 36px; height: 36px; border-radius: 50%; background: #f4f4f6; color: #555;
      display: inline-flex; align-items: center; justify-content: center; text-decoration: none;
      transition: all 0.2s; font-size: 14px;
    }
    .share-btn:hover { background: #ff6b00; color: #fff; transform: translateY(-2px); }

    .author-box {
      background: #ffffff; border-radius: 20px; padding: 28px;
      box-shadow: 0 6px 24px rgba(3, 67, 149, 0.08); display: flex; align-items: center; gap: 20px;
      margin-bottom: 40px; border: 1px solid #eef2f8;
    }
    .author-img { width: 80px; height: 80px; border-radius: 50%; object-fit: cover; flex-shrink: 0; border: 3px solid #ccdaf5; }
    .author-name { font-family: 'Baloo 2', cursive; font-size: 20px; font-weight: 800; color: #1a1a2e; margin-bottom: 4px; }
    .author-title { font-family: 'Catamaran', sans-serif; font-size: 13px; font-weight: 700; color: #ff6b00; text-transform: uppercase; letter-spacing: 0.8px; margin-bottom: 8px; }
    .author-bio { font-family: 'Catamaran', sans-serif; font-size: 14.5px; color: #666; line-height: 1.6; margin: 0; }

    .sidebar-widget {
      background: #ffffff; border-radius: 20px; padding: 26px;
      box-shadow: 0 4px 20px rgba(3, 67, 149, 0.06); border: 1px solid #eef2f8; margin-bottom: 28px;
    }
    .widget-title {
      font-family: 'Baloo 2', cursive; font-size: 20px; font-weight: 800; color: #1a1a2e;
      margin-bottom: 18px; padding-bottom: 10px; border-bottom: 2px solid #e8f0fb; position: relative;
    }
    .widget-title::after {
      content: ''; position: absolute; bottom: -2px; left: 0; width: 40px; height: 2px; background: #ff6b00;
    }

    .cta-widget {
      background: linear-gradient(135deg, #034395 0%, #1a6fd4 100%);
      color: #fff; border-radius: 24px; padding: 32px 24px; text-align: center; position: relative; overflow: hidden;
      box-shadow: 0 12px 32px rgba(3, 67, 149, 0.25);
    }
    .cta-widget h3 { font-family: 'Baloo 2', cursive; font-size: 24px; font-weight: 800; color: #fff; margin-bottom: 10px; }
    .cta-widget p { font-family: 'Catamaran', sans-serif; font-size: 14.5px; color: rgba(255,255,255,0.9); line-height: 1.6; margin-bottom: 22px; }
    .cta-btn {
      display: inline-block; width: 100%; background: linear-gradient(135deg, #ff6b00, #ff8c35);
      color: #fff; font-family: 'Baloo 2', cursive; font-size: 16px; font-weight: 700;
      padding: 13px 20px; border-radius: 30px; text-decoration: none; transition: transform 0.2s, box-shadow 0.2s;
      box-shadow: 0 4px 16px rgba(255, 107, 0, 0.35); text-align: center;
    }
    .cta-btn:hover { transform: translateY(-2px); box-shadow: 0 8px 24px rgba(255, 107, 0, 0.45); color: #fff; }

    .pop-post-item {
      display: flex; align-items: center; gap: 14px; margin-bottom: 16px; text-decoration: none;
    }
    .pop-post-img { width: 68px; height: 68px; border-radius: 12px; object-fit: cover; flex-shrink: 0; }
    .pop-post-title { font-family: 'Baloo 2', cursive; font-size: 15px; font-weight: 700; color: #1a1a2e; line-height: 1.35; margin-bottom: 4px; transition: color 0.2s; }
    .pop-post-item:hover .pop-post-title { color: #034395; }
    .pop-post-date { font-family: 'Catamaran', sans-serif; font-size: 12px; color: #888; }`;

const formatHeroTitle = (titleStr) => {
  const str = String(titleStr || '').trim();
  if (!str) return 'Blog Post';
  if (/<[a-z][\s\S]*>/i.test(str)) return str;

  const words = str.split(/\s+/);
  if (words.length <= 2) {
    return `<span class="accent">${escapeHtml(str)}</span>`;
  }
  const highlightCount = Math.min(Math.max(2, Math.ceil(words.length * 0.4)), 5);
  const mainWords = words.slice(0, words.length - highlightCount).join(' ');
  const accentWords = words.slice(words.length - highlightCount).join(' ');

  return `${escapeHtml(mainWords)} <span class="accent">${escapeHtml(accentWords)}</span>`;
};

const formatEyebrow = (category) => {
  const cat = String(category || 'Child Development').trim();
  const catLower = cat.toLowerCase();
  let icon = '🎨';
  if (catLower.includes('development') || catLower.includes('brain') || catLower.includes('child')) icon = '🧠';
  else if (catLower.includes('academy') || catLower.includes('guide') || catLower.includes('review')) icon = '🏛️';
  else if (catLower.includes('parent')) icon = '👨‍👩‍👧';
  else if (catLower.includes('craft') || catLower.includes('art')) icon = '🎨';

  return `<div class="page-eyebrow eyebrow-blue">${icon} ${escapeHtml(cat)}</div>`;
};

// ==================== HTML TEMPLATE ====================

const generateHtml = (blog, extras = {}) => {
  const b = normalizeBlog(blog);
  const design = b.design;
  const recentPosts = Array.isArray(extras.recentPosts) ? extras.recentPosts : [];

  const formatDateShort = (date) => {
    const d = new Date(date);
    const day = d.getDate();
    const suffix = day % 10 === 1 && day !== 11 ? 'st'
      : day % 10 === 2 && day !== 12 ? 'nd'
        : day % 10 === 3 && day !== 13 ? 'rd' : 'th';
    const month = d.toLocaleDateString('en-US', { month: 'long' });
    return `${day}${suffix} ${month}, ${d.getFullYear()}`;
  };

  const metaParts = [];
  if (design.showAuthor) metaParts.push(`<div class="article-meta-item"><img src="assets/img/blog/author-1.webp" alt="${escapeHtml(b.author)}" class="meta-avatar"><span>By ${escapeHtml(b.author)}</span></div>`);
  if (design.showDate) metaParts.push(`<div class="article-meta-item"><i class="fas fa-calendar-alt"></i><span>${formatDate(b.publishedAt)}</span></div>`);
  metaParts.push(`<div class="article-meta-item"><i class="fas fa-clock"></i><span>${readMinutes(b.blocks)} min read</span></div>`);
  if (design.showCategory && b.category) {
    metaParts.push(`<div class="article-meta-item"><i class="fas fa-folder-open"></i><span>${escapeHtml(b.category)}</span></div>`);
  }

  const bodyHtml = b.blocks.length
    ? b.blocks.map((block) => renderBlock(block, design)).join('\n')
    : (b.excerpt ? `<p>${escapeHtml(b.excerpt)}</p>` : '');

  const tagCloud = b.tags
    .map((t) => `<span class="tag-pill">${escapeHtml(t)}</span>`).join('\n                  ');

  const shareUrl = `https://www.lilsculpr.com/${b.pageUrl}`;
  // Facebook and WhatsApp need a full address to show the picture
  const shareImage = b.coverImage || 'https://www.lilsculpr.com/assets/img/blog/blog-1.webp';

  const recentPostHtml = recentPosts.slice(0, 3).map((p) => {
    const np = normalizeBlog(p);
    return `                <a href="${escapeHtml(np.pageUrl)}" class="pop-post-item">
                  <img src="${escapeHtml(np.coverImage || 'assets/img/blog/blog-2.webp')}" alt="${escapeHtml(np.title)}" class="pop-post-img">
                  <div>
                    <div class="pop-post-title">${escapeHtml(np.title)}</div>
                    <div class="pop-post-date"><i class="fas fa-calendar-alt" style="color:#ff6b00;margin-right:4px;"></i> ${formatDateShort(np.publishedAt)}</div>
                  </div>
                </a>`;
  }).join('\n');

  return `<!doctype html>
<html class="no-js" lang="en">
  <head>
    <!-- Google tag (gtag.js) -->
    <script async src="https://www.googletagmanager.com/gtag/js?id=G-D1YV5MFGNH"></script>
    <script>
      window.dataLayer = window.dataLayer || [];
      function gtag() { dataLayer.push(arguments); }
      gtag("js", new Date());
      gtag("config", "G-D1YV5MFGNH");
    </script>
    <meta charset="utf-8" />
    <meta http-equiv="x-ua-compatible" content="IE=edge" />
    <title>${escapeHtml(b.metaTitle)}</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />

    <!-- SEO Essentials -->
    <meta name="author" content="Lil Sculpr Clay Modeling Academy" />
    <meta name="description" content="${escapeHtml(b.metaDescription)}" />

    <!-- Open Graph / Facebook -->
    <meta property="og:type" content="article" />
    <meta property="og:title" content="${escapeHtml(b.title)}" />
    <meta property="og:description" content="${escapeHtml(b.metaDescription)}" />
    <meta property="og:url" content="${shareUrl}" />
    <meta property="og:image" content="${escapeHtml(shareImage)}" />

    <!-- Twitter -->
    <meta property="twitter:card" content="summary_large_image" />
    <meta property="twitter:title" content="${escapeHtml(b.title)}" />
    <meta property="twitter:description" content="${escapeHtml(b.metaDescription)}" />
    <meta property="twitter:image" content="${escapeHtml(shareImage)}" />
    <link rel="canonical" href="${shareUrl}" />

    <!-- Google Tag Manager -->
    <script>
      (function (w, d, s, l, i) {
        w[l] = w[l] || [];
        w[l].push({ "gtm.start": new Date().getTime(), event: "gtm.js" });
        var f = d.getElementsByTagName(s)[0],
          j = d.createElement(s),
          dl = l != "dataLayer" ? "&l=" + l : "";
        j.async = true;
        j.src = "https://www.googletagmanager.com/gtm.js?id=" + i + dl;
        f.parentNode.insertBefore(j, f);
      })(window, document, "script", "dataLayer", "GTM-KK89945D");
    </script>

    <!-- Favicons -->
    <link rel="icon" href="favicon.ico" sizes="any" />
    <link rel="icon" type="image/png" sizes="48x48" href="favicon-48x48.png" />
    <link rel="icon" type="image/png" sizes="32x32" href="favicon-32x32.png" />
    <link rel="icon" type="image/png" sizes="16x16" href="favicon-16x16.png" />
    <link rel="icon" type="image/png" sizes="192x192" href="android-chrome-192x192.png" />
    <link rel="icon" type="image/png" sizes="512x512" href="android-chrome-512x512.png" />
    <link rel="apple-touch-icon" sizes="180x180" href="apple-touch-icon.png" />

    <!-- Google Fonts -->
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link
      rel="stylesheet"
      href="https://fonts.googleapis.com/css2?family=Baloo+2:wght@400;500;600;700;800&family=Catamaran:wght@100;200;300;400;500;600;700;800;900&display=swap"
    />

    <!-- Styles -->
    <link rel="stylesheet" href="assets/css/bootstrap.min.css" />
    <link rel="stylesheet" href="assets/css/fontawesome.min.css" />
    <link rel="stylesheet" href="assets/css/slick.min.css" />
    <link rel="stylesheet" href="assets/css/style.css" />
    <link rel="stylesheet" href="assets/css/custom.css" />

    <!-- Facebook Pixel -->
    <script>
      !(function (f, b, e, v, n, t, s) {
        if (f.fbq) return;
        n = f.fbq = function () {
          n.callMethod
            ? n.callMethod.apply(n, arguments)
            : n.queue.push(arguments);
        };
        if (!f._fbq) f._fbq = n;
        n.push = n;
        n.loaded = !0;
        n.version = "2.0";
        n.queue = [];
        t = b.createElement(e);
        t.async = !0;
        t.src = v;
        s = b.getElementsByTagName(e)[0];
        s.parentNode.insertBefore(t, s);
      })(
        window,
        document,
        "script",
        "https://connect.facebook.net/en_US/fbevents.js"
      );
      fbq("init", "886450287373984");
      fbq("track", "PageView");
    </script>

    <style>
      .fal, .fab, .fas, .far { font-display: swap; }
${pageStyles(design)}
    </style>
  </head>

  <body>
    <!-- Preloader -->
    <div class="preloader"><div class="preloader-inner"><img src="assets/img/logo.webp" alt="Lil Sculpr" width="188"></div></div>

    <!-- Google Tag Manager (noscript) -->
    <noscript
      ><iframe
        src="https://www.googletagmanager.com/ns.html?id=GTM-KK89945D"
        height="0"
        width="0"
        style="display: none; visibility: hidden"
      ></iframe
    ></noscript>
    <noscript
      ><img
        height="1"
        width="1"
        style="display: none"
        src="https://www.facebook.com/tr?id=886450287373984&ev=PageView&noscript=1"
    /></noscript>

    <script src="assets/js/header.js"></script>

    <main>
      <!-- HERO SECTION -->
      <section class="blog-detail-hero">
        <div class="container text-center">
          ${formatEyebrow(b.category)}
          <h1 class="page-hero-title" style="max-width:860px;margin:0 auto 16px;">
            ${formatHeroTitle(b.title)}
          </h1>
          <p class="page-hero-subtitle" style="max-width:700px;">
            ${escapeHtml(b.excerpt)}
          </p>
          <div class="article-meta-bar">
            ${metaParts.join('\n            ')}
          </div>
        </div>
      </section>

      <!-- ARTICLE MAIN CONTENT SECTION -->
      <section style="padding: 40px 0 90px; background: #ffffff;">
        <div class="container">
          <div class="row g-5">
            <!-- Main Article Column (Left 8 cols) -->
            <div class="col-lg-8">
              <article class="article-body-content">
                
                ${design.showImage ? `<div class="article-featured-img-wrap">
                  <img src="${escapeHtml(b.coverImage || 'assets/img/blog/blog-1.webp')}" alt="${escapeHtml(b.title)}">
                </div>` : ''}

                ${bodyHtml}

                <!-- Tags and Share Row -->
                <div class="tags-share-bar">
                  <div>
                    ${tagCloud ? `<span style="font-family:'Baloo 2',cursive;font-size:15px;font-weight:700;color:#333;margin-right:8px;">Tags:</span>
                    ${tagCloud}` : ''}
                  </div>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <span style="font-family:'Baloo 2',cursive;font-size:15px;font-weight:700;color:#333;margin-right:4px;">Share:</span>
                    <a href="https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareUrl)}" target="_blank" class="share-btn" title="Share on Facebook"><i class="fab fa-facebook-f"></i></a>
                    <a href="https://api.whatsapp.com/send?text=${encodeURIComponent(b.title + ' ' + shareUrl)}" target="_blank" class="share-btn" title="Share on WhatsApp"><i class="fab fa-whatsapp"></i></a>
                    <a href="https://pinterest.com/pin/create/button/?url=${encodeURIComponent(shareUrl)}" target="_blank" class="share-btn" title="Share on Pinterest"><i class="fab fa-pinterest-p"></i></a>
                  </div>
                </div>

                <!-- Author Bio -->
                <div class="author-box">
                  <img src="assets/img/blog/author-1.webp" alt="Author" class="author-img">
                  <div>
                    <div class="author-name">${escapeHtml(b.author)}</div>
                    ${b.authorRole ? `<div class="author-title">${escapeHtml(b.authorRole)}</div>` : ''}
                    <p class="author-bio">
                      Sharing knowledge and stories from Lil Sculpr Clay Modeling Academy.
                    </p>
                  </div>
                </div>
              </article>
            </div>

            <!-- Sidebar Column (Right 4 cols) -->
            <div class="col-lg-4">
              <div style="position:sticky;top:100px;">
                
                <!-- CTA Widget -->
                <div class="cta-widget mb-4">
                  <div style="font-size:32px;margin-bottom:8px;">🎨</div>
                  <h3>Book a Free Trial Class</h3>
                  <p>Give your child the gift of creative hands-on learning. Join a trial session at our Anna Nagar Chennai studio!</p>
                  <a href="enroll.html" class="cta-btn">Register Free Trial <i class="fas fa-arrow-right" style="margin-left:6px;"></i></a>
                </div>

                <!-- Popular / Other Blogs Widget -->
                ${recentPostHtml ? `
                <div class="sidebar-widget">
                  <h4 class="widget-title">Related Articles</h4>
                  ${recentPostHtml}
                </div>` : ''}

                <!-- Quick Highlights Widget -->
                <div class="sidebar-widget">
                  <h4 class="widget-title">Why Lil Sculpr?</h4>
                  <ul style="list-style:none;padding:0;margin:0;font-family:'Catamaran',sans-serif;font-size:14.5px;color:#555;">
                    <li style="margin-bottom:10px;display:flex;align-items:center;gap:10px;">
                      <i class="fas fa-check-circle" style="color:#034395;"></i> 12-Level Structured Curriculum
                    </li>
                    <li style="margin-bottom:10px;display:flex;align-items:center;gap:10px;">
                      <i class="fas fa-check-circle" style="color:#ff6b00;"></i> 15+ National Awards &amp; Honors
                    </li>
                    <li style="margin-bottom:10px;display:flex;align-items:center;gap:10px;">
                      <i class="fas fa-check-circle" style="color:#034395;"></i> 565+ Happy Students Trained
                    </li>
                    <li style="display:flex;align-items:center;gap:10px;">
                      <i class="fas fa-check-circle" style="color:#ff6b00;"></i> Certified Non-Toxic Materials
                    </li>
                  </ul>
                </div>

              </div>
            </div>

          </div>
        </div>
      </section>
    </main>

    <a href="https://wa.me/919600443185" class="whatsapp-float" target="_blank" title="Chat on WhatsApp"><i class="fab fa-whatsapp"></i></a>

    <div id="footer-placeholder"></div>
    <script src="assets/js/footer.js"></script>
    <script src="assets/js/jquery-3.5.0.min.js"></script>
    <script src="assets/js/bootstrap.min.js"></script>
    <script src="assets/js/slick.min.js"></script>
    <script src="assets/js/jquery.magnific-popup.min.js"></script>
    <script src="assets/js/imagesloaded.pkgd.min.js"></script>
    <script src="assets/js/isotope.pkgd.min.js"></script>
    <script src="assets/js/jquery-ui.min.js"></script>
    <script src="assets/js/jquery.counterup.min.js"></script>
    <script src="assets/js/parallax.min.js"></script>
    <script src="assets/js/vscustom-carousel.min.js"></script>
    <script src="assets/js/wow.min.js"></script>
    <script src="assets/js/main.min.js"></script>
  </body>
</html>
`;
};

// ==================== MAIN ====================

// Save a copy to the local demo website folder when it exists (dev machines)
const saveLocalCopy = (pageUrl, html) => {
  try {
    const fs = require('fs');
    const path = require('path');
    const demoDir = path.resolve(__dirname, '../../lilsculpr-demo-website');
    if (fs.existsSync(demoDir)) {
      const localFile = path.join(demoDir, pageUrl);
      fs.writeFileSync(localFile, html, 'utf8');
      console.log(`💾 Saved blog page locally: ${localFile}`);
    }
  } catch (err) {
    console.warn('⚠️ Local file save skipped:', err.message);
  }
};

// Build one blog's page without uploading it → { remotePath, content }
const buildPageFile = (blog, extras = {}) => {
  const b = normalizeBlog(blog);
  const html = generateHtml(b, extras);
  saveLocalCopy(b.pageUrl, html);
  return { remotePath: b.pageUrl, content: html };
};

const generateAndUpload = async (blog, extras = {}) => {
  const file = buildPageFile(blog, extras);
  const result = await uploadToFTP([file]);
  result.pageFileName = file.remotePath;
  return result;
};

/**
 * Rebuild many blog pages from the database and upload them in ONE FTP
 * session. Used to restore pages that were removed from the server.
 *   entries: [{ blog, extras }]
 * Returns { success, uploaded[], built[{ id, pageUrl }], failed[{ id, title, message }], message? }
 */
const republishBlogs = async (entries) => {
  const files = [];
  const built = [];
  const failed = [];

  for (const { blog, extras } of entries) {
    try {
      const file = buildPageFile(blog, extras || {});
      files.push(file);
      built.push({ id: String(blog._id), title: blog.title, pageUrl: file.remotePath });
    } catch (err) {
      console.error(`❌ Could not build blog page "${blog.title}":`, err.message);
      failed.push({ id: String(blog._id), title: blog.title, message: err.message });
    }
  }

  if (files.length === 0) {
    return { success: failed.length === 0, uploaded: [], built, failed };
  }

  const result = await uploadToFTP(files);
  return {
    success: !!result.success,
    message: result.message,
    uploaded: result.uploaded || [],
    built,
    failed
  };
};

const deleteBlogFiles = async (blog) => {
  const { host, port, user, password, targetDir } = getFtpConfig();

  if (!host || !user) {
    console.warn('⚠️ FTP details missing (FTP_HOST/FTP_USER) — skipping FTP delete');
    return { success: false, message: 'FTP details not configured', removed: [] };
  }

  const ftp = require('basic-ftp');
  const b = normalizeBlog(blog);

  const client = new ftp.Client(30000);
  client.ftp.verbose = false;

  try {
    console.log(`📡 Connecting to FTP ${host}:${port}...`);
    await client.access({ host, port, user, password, secure: false });

    const pwd = await client.pwd();
    const cleanPwd = pwd.replace(/\/+$/, '');
    const cleanTarget = String(targetDir || '/').replace(/\/+$/, '');

    let baseDir = '';
    if (cleanTarget && cleanTarget !== '/' && cleanTarget !== cleanPwd) {
      baseDir = cleanTarget.replace(/^\/+|\/+$/g, '');
    }

    const remotePath = baseDir ? require('path').posix.join(baseDir, b.pageUrl) : b.pageUrl;

    try {
      await client.remove(remotePath);
      console.log(`🗑️ Removed: ${remotePath}`);
      return { success: true, removed: [remotePath] };
    } catch (e) {
      console.log(`⚠️ Could not delete ${remotePath}: ${e.message}`);
      return { success: true, removed: [], message: e.message };
    }
  } catch (error) {
    console.error('❌ FTP delete failed:', error.message);
    return { success: false, message: error.message };
  } finally {
    client.close();
  }
};

module.exports = {
  normalizeBlog,
  readMinutes,
  generateHtml,
  generateAndUpload,
  republishBlogs,
  deleteBlogFiles
};
