const crypto = require('crypto');

const CATEGORIES = new Set(['server-update', 'community']);
const STATUSES = new Set(['draft', 'published']);

function usernameSet(value) {
    return new Set(String(value || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
}
function slugify(value) {
    const base = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70) || 'bai-viet';
    return base + '-' + crypto.randomBytes(4).toString('hex');
}
function cleanText(value, max) {
    return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
function newsAccess(username) {
    const name = String(username || '').toLowerCase();
    if (usernameSet(process.env.NEWS_OWNER_USERNAMES).has(name)) return 'owner';
    if (usernameSet(process.env.NEWS_STAFF_USERNAMES).has(name)) return 'staff';
    return null;
}
async function ensureNewsSchema(pool) {
    await pool.query(\`CREATE TABLE IF NOT EXISTS nightmare_news_articles (
        id CHAR(36) PRIMARY KEY,
        slug VARCHAR(100) NOT NULL UNIQUE,
        category ENUM('server-update','community') NOT NULL,
        title VARCHAR(180) NOT NULL,
        excerpt VARCHAR(400) NOT NULL DEFAULT '',
        content MEDIUMTEXT NOT NULL,
        cover_image VARCHAR(500) NULL,
        status ENUM('draft','published') NOT NULL DEFAULT 'draft',
        author_username VARCHAR(16) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        published_at TIMESTAMP NULL,
        INDEX idx_news_public (status, category, published_at),
        INDEX idx_news_author (author_username, updated_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4\`);
}
function registerNews(app, pool, authenticateToken) {
    const ready = ensureNewsSchema(pool).catch(err => {
        console.error('[News] Schema initialization failed:', err.code || 'DB_ERROR');
        throw err;
    });
    app.get('/api/news', async (req, res) => {
        try {
            await ready;
            const category = String(req.query.category || '').trim();
            if (category && !CATEGORIES.has(category)) return res.status(400).json({ status: 'error', message: 'Chuyên mục không hợp lệ.' });
            const params = [];
            let where = "status='published'";
            if (category) { where += ' AND category=?'; params.push(category); }
            const [rows] = await pool.execute(
                \`SELECT id, slug, category, title, excerpt, cover_image AS coverImage,
                        author_username AS author, created_at AS createdAt, updated_at AS updatedAt,
                        published_at AS publishedAt
                 FROM nightmare_news_articles WHERE \${where}
                 ORDER BY COALESCE(published_at, created_at) DESC LIMIT 100\`, params
            );
            return res.json({ status: 'success', articles: rows });
        } catch (err) {
            console.error('[News] List failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Tin tức hiện chưa tải được.' });
        }
    });
    app.get('/api/news/:slug', async (req, res) => {
        try {
            await ready;
            const [rows] = await pool.execute(
                \`SELECT id, slug, category, title, excerpt, content, cover_image AS coverImage,
                        author_username AS author, created_at AS createdAt, updated_at AS updatedAt,
                        published_at AS publishedAt
                 FROM nightmare_news_articles WHERE slug=? AND status='published' LIMIT 1\`,
                [String(req.params.slug || '').slice(0, 100)]
            );
            if (!rows.length) return res.status(404).json({ status: 'error', message: 'Không tìm thấy bài viết.' });
            return res.json({ status: 'success', article: rows[0] });
        } catch (err) {
            console.error('[News] Article read failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không đọc được bài viết.' });
        }
    });
    app.get('/api/news/manage/access', authenticateToken, async (req, res) => {
        const role = newsAccess(req.user.username);
        return res.json({ status: 'success', canManage: Boolean(role), role });
    });
    app.get('/api/news/manage/articles', authenticateToken, async (req, res) => {
        const role = newsAccess(req.user.username);
        if (!role) return res.status(403).json({ status: 'error', message: 'Bạn không có quyền quản lý tin tức.' });
        try {
            await ready;
            const [rows] = role === 'owner'
                ? await pool.execute(\`SELECT id, slug, category, title, excerpt, status, author_username AS author,
                    created_at AS createdAt, updated_at AS updatedAt, published_at AS publishedAt
                    FROM nightmare_news_articles ORDER BY updated_at DESC LIMIT 200\`)
                : await pool.execute(\`SELECT id, slug, category, title, excerpt, status, author_username AS author,
                    created_at AS createdAt, updated_at AS updatedAt, published_at AS publishedAt
                    FROM nightmare_news_articles WHERE LOWER(author_username)=LOWER(?) ORDER BY updated_at DESC LIMIT 100\`,
                    [req.user.username]);
            return res.json({ status: 'success', articles: rows });
        } catch (err) {
            console.error('[News] Manage list failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không tải được danh sách quản lý.' });
        }
    });
    app.get('/api/news/manage/articles/:id', authenticateToken, async (req, res) => {
        const role = newsAccess(req.user.username);
        if (!role) return res.status(403).json({ status: 'error', message: 'Bạn không có quyền quản lý tin tức.' });
        try {
            await ready;
            const sql = role === 'owner'
                ? 'SELECT id, slug, category, title, excerpt, content, cover_image AS coverImage, status FROM nightmare_news_articles WHERE id=? LIMIT 1'
                : 'SELECT id, slug, category, title, excerpt, content, cover_image AS coverImage, status FROM nightmare_news_articles WHERE id=? AND LOWER(author_username)=LOWER(?) LIMIT 1';
            const params = role === 'owner' ? [req.params.id] : [req.params.id, req.user.username];
            const [rows] = await pool.execute(sql, params);
            if (!rows.length) return res.status(404).json({ status: 'error', message: 'Không tìm thấy bài viết.' });
            return res.json({ status: 'success', article: rows[0] });
        } catch (err) {
            console.error('[News] Manage article read failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không đọc được bài viết.' });
        }
    });

    app.post('/api/news/manage/articles', authenticateToken, async (req, res) => {
        const role = newsAccess(req.user.username);
        if (!role) return res.status(403).json({ status: 'error', message: 'Bạn không có quyền đăng tin.' });
        const category = String(req.body?.category || '');
        const title = cleanText(req.body?.title, 180);
        const excerpt = cleanText(req.body?.excerpt, 400);
        const content = cleanText(req.body?.content, 50000);
        const status = String(req.body?.status || 'draft');
        const coverImage = cleanText(req.body?.coverImage, 500);
        if (!CATEGORIES.has(category) || title.length < 3 || content.length < 3 || !STATUSES.has(status))
            return res.status(400).json({ status: 'error', message: 'Vui lòng nhập tiêu đề, nội dung và chuyên mục hợp lệ.' });
        if (coverImage && !/^https:\/\/[^\s]+$/i.test(coverImage))
            return res.status(400).json({ status: 'error', message: 'Ảnh bìa phải là đường dẫn HTTPS hợp lệ.' });
        try {
            await ready;
            const id = crypto.randomUUID();
            const slug = slugify(title);
            await pool.execute(\`INSERT INTO nightmare_news_articles
                (id, slug, category, title, excerpt, content, cover_image, status, author_username, published_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, \${status === 'published' ? 'NOW()' : 'NULL'})\`,
                [id, slug, category, title, excerpt, content, coverImage || null, status, req.user.username]);
            return res.status(201).json({ status: 'success', id, slug });
        } catch (err) {
            console.error('[News] Create failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không tạo được bài viết.' });
        }
    });
    app.put('/api/news/manage/articles/:id', authenticateToken, async (req, res) => {
        const role = newsAccess(req.user.username);
        if (!role) return res.status(403).json({ status: 'error', message: 'Bạn không có quyền sửa tin.' });
        const category = String(req.body?.category || '');
        const title = cleanText(req.body?.title, 180);
        const excerpt = cleanText(req.body?.excerpt, 400);
        const content = cleanText(req.body?.content, 50000);
        const status = String(req.body?.status || 'draft');
        const coverImage = cleanText(req.body?.coverImage, 500);
        if (!CATEGORIES.has(category) || title.length < 3 || content.length < 3 || !STATUSES.has(status))
            return res.status(400).json({ status: 'error', message: 'Dữ liệu bài viết không hợp lệ.' });
        if (coverImage && !/^https:\/\/[^\s]+$/i.test(coverImage))
            return res.status(400).json({ status: 'error', message: 'Ảnh bìa phải là đường dẫn HTTPS hợp lệ.' });
        try {
            await ready;
            const sql = role === 'owner'
                ? \`UPDATE nightmare_news_articles SET category=?, title=?, excerpt=?, content=?, cover_image=?, status=?, updated_at=NOW(),
                   published_at=CASE WHEN ?='published' THEN COALESCE(published_at, NOW()) ELSE NULL END WHERE id=?\`
                : \`UPDATE nightmare_news_articles SET category=?, title=?, excerpt=?, content=?, cover_image=?, status=?, updated_at=NOW(),
                   published_at=CASE WHEN ?='published' THEN COALESCE(published_at, NOW()) ELSE NULL END
                   WHERE id=? AND LOWER(author_username)=LOWER(?)\`;
            const params = [category, title, excerpt, content, coverImage || null, status, status, req.params.id];
            if (role !== 'owner') params.push(req.user.username);
            const [result] = await pool.execute(sql, params);
            if (!result.affectedRows) return res.status(404).json({ status: 'error', message: 'Không tìm thấy bài viết hoặc bạn không sở hữu bài này.' });
            return res.json({ status: 'success', updated: true });
        } catch (err) {
            console.error('[News] Update failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không cập nhật được bài viết.' });
        }
    });
    app.delete('/api/news/manage/articles/:id', authenticateToken, async (req, res) => {
        const role = newsAccess(req.user.username);
        if (!role) return res.status(403).json({ status: 'error', message: 'Bạn không có quyền xóa tin.' });
        try {
            await ready;
            const [result] = role === 'owner'
                ? await pool.execute('DELETE FROM nightmare_news_articles WHERE id=?', [req.params.id])
                : await pool.execute('DELETE FROM nightmare_news_articles WHERE id=? AND LOWER(author_username)=LOWER(?)', [req.params.id, req.user.username]);
            if (!result.affectedRows) return res.status(404).json({ status: 'error', message: 'Không tìm thấy bài viết hoặc bạn không sở hữu bài này.' });
            return res.json({ status: 'success', deleted: true });
        } catch (err) {
            console.error('[News] Delete failed:', err.code || 'DB_ERROR');
            return res.status(503).json({ status: 'error', message: 'Không xóa được bài viết.' });
        }
    });
}
module.exports = { registerNews };