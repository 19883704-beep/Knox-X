// server.js - AnimeSAO Pro Backend Optimizado v2
const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const helmet = require('helmet');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 5000;
const BASE_URL = 'https://www3.animeflv.net';

// ==================== CACHE INTELIGENTE ====================
const cache = new Map();
const CACHE_TTL = {
    'latest': 5 * 60 * 1000,
    'trending': 15 * 60 * 1000,
    'genre': 10 * 60 * 1000,
    'search': 5 * 60 * 1000,
    'info': 60 * 60 * 1000,
    'video': 30 * 60 * 1000,
    'featured': 10 * 60 * 1000
};

const cacheGet = (key) => {
    const item = cache.get(key);
    if (!item) return null;
    const ttl = CACHE_TTL[key.split('_')[0]] || 15 * 60 * 1000;
    if (Date.now() - item.timestamp > ttl) {
        cache.delete(key);
        return null;
    }
    return item.data;
};

const cacheSet = (key, data) => {
    cache.set(key, { data, timestamp: Date.now() });
};

// ==================== PNG ICON GENERATOR (PWA) ====================
const zlib = require('zlib');

function makeCRC32Table() {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c;
    }
    return t;
}
const CRC_TABLE = makeCRC32Table();
function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}
function generatePNG(size, bgR, bgG, bgB, accentR, accentG, accentB) {
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(size, 0);
    ihdrData.writeUInt32BE(size, 4);
    ihdrData[8] = 8; ihdrData[9] = 2;
    const ihdr = pngChunk('IHDR', ihdrData);
    const rawRows = [];
    for (let y = 0; y < size; y++) {
        const row = Buffer.alloc(1 + size * 3);
        row[0] = 0;
        const cx = size / 2, cy = size / 2, r = size * 0.38;
        for (let x = 0; x < size; x++) {
            const dist = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
            const inCircle = dist <= r;
            const isBar1 = !inCircle && y >= size * 0.30 && y <= size * 0.42 && x >= size * 0.22 && x <= size * 0.78;
            const isBar2 = !inCircle && y >= size * 0.47 && y <= size * 0.59 && x >= size * 0.22 && x <= size * 0.78;
            const isBar3 = !inCircle && y >= size * 0.64 && y <= size * 0.76 && x >= size * 0.22 && x <= size * 0.55;
            const useAccent = inCircle || isBar1 || isBar2 || isBar3;
            row[1 + x * 3] = useAccent ? accentR : bgR;
            row[1 + x * 3 + 1] = useAccent ? accentG : bgG;
            row[1 + x * 3 + 2] = useAccent ? accentB : bgB;
        }
        rawRows.push(row);
    }
    const raw = Buffer.concat(rawRows);
    const compressed = zlib.deflateSync(raw, { level: 6 });
    const idat = pngChunk('IDAT', compressed);
    const iend = pngChunk('IEND', Buffer.alloc(0));
    return Buffer.concat([sig, ihdr, idat, iend]);
}
const icon192 = generatePNG(192, 10, 14, 39, 124, 140, 255);
const icon512 = generatePNG(512, 10, 14, 39, 124, 140, 255);

// ==================== MIDDLEWARE ====================
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
app.use(cors());

app.get('/icon-192.png', (req, res) => {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(icon192);
});
app.get('/icon-512.png', (req, res) => {
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.end(icon512);
});

app.use(express.static('public'));
app.use(express.json());

const axiosInstance = axios.create({
    baseURL: BASE_URL,
    timeout: 20000,
    headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7',
        'Referer': 'https://www3.animeflv.net/'
    }
});

// ==================== RETRY LOGIC ====================
const retryRequest = async (fn, maxRetries = 3) => {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
        try {
            return await fn();
        } catch (error) {
            if (attempt === maxRetries - 1) throw error;
            const delayMs = Math.min(1000 * Math.pow(2, attempt), 5000);
            await new Promise(resolve => setTimeout(resolve, delayMs));
        }
    }
};

// ==================== UTILIDADES ====================
const validatePage = (page) => {
    const p = parseInt(page, 10);
    return (isNaN(p) || p < 1) ? 1 : p;
};

const validateGenre = (genre) => {
    if (!genre || typeof genre !== 'string') return null;
    return genre.toLowerCase().replace(/[^a-z0-9-]/g, '');
};

const pickFirstText = ($, selectors, fallback = 'Sin título') => {
    for (const selector of selectors) {
        const text = $(selector).first().text().trim();
        if (text) return text;
    }
    return fallback;
};

const pickMetaContent = ($, selectors, fallback = '') => {
    for (const selector of selectors) {
        const value = $(selector).first().attr('content');
        if (value && String(value).trim()) return String(value).trim();
    }
    return fallback;
};

const normalizeAnime = (anime) => {
    return {
        id: anime.id || '',
        title: String(anime.title || 'Sin título').substring(0, 200),
        cover: String(anime.cover || ''),
        type: String(anime.type || 'Anime').substring(0, 50),
        rating: anime.rating ? String(anime.rating).substring(0, 10) : '',
        lastEpisode: anime.lastEpisode ? String(anime.lastEpisode).substring(0, 10) : ''
    };
};

const normalizeEpisode = (ep) => {
    return {
        number: ep.number || ep.ep || 0,
        id: ep.id || ep.slug || ''
    };
};

// ==================== DEDUPLICACIÓN ====================
const deduplicateAnimes = (animes) => {
    const seen = new Set();
    return animes.filter(anime => {
        if (!anime.id || seen.has(anime.id)) return false;
        seen.add(anime.id);
        return true;
    });
};

// ==================== ERROR HANDLER ====================
const handleApiError = (error, context) => {
    console.error(`[API] Error en ${context}:`, error.message);
    if (error.response) {
        console.error(`[API] Status: ${error.response.status}`);
    }
    return {
        success: false,
        error: `Error en ${context}`,
        data: context.includes('video') ? null : []
    };
};

// ==================== ENDPOINTS ====================

app.get('/api/latest', async (req, res) => {
    try {
        const page = validatePage(req.query.page);
        const nocache = req.query.nocache === 'true';
        const cacheKey = `latest_${page}`;
        
        if (!nocache) {
            let cachedData = cacheGet(cacheKey);
            if (cachedData) {
                return res.json({ success: true, data: cachedData });
            }
        }

        const data = await retryRequest(() => 
            axiosInstance.get(`/browse?order=added&page=${page}`)
        );
        
        const $ = cheerio.load(data.data);
        const animes = [];

        $('.ListAnimes li').each((i, el) => {
            const link = $(el).find('a').attr('href') || '';
            const id = link.replace('/anime/', '').trim();
            const imgSrc = $(el).find('img').attr('src') || '';
            const coverUrl = imgSrc.startsWith('http') ? imgSrc : `${BASE_URL}${imgSrc}`;
            const title = $(el).find('h3.Title').text().trim() || $(el).find('.Title').text().trim() || 'Sin título';
            
            if (id && id.length > 0) {
                animes.push(normalizeAnime({
                    id,
                    title,
                    cover: coverUrl,
                    type: $(el).find('.Type').text().trim()
                }));
            }
        });

        const deduplicated = deduplicateAnimes(animes);
        if (deduplicated.length === 0) {
            return res.json({ success: true, data: [] });
        }

        cacheSet(cacheKey, deduplicated);
        res.json({ success: true, data: deduplicated });
    } catch (error) {
        res.status(500).json(handleApiError(error, 'GET /api/latest'));
    }
});

app.get('/api/trending', async (req, res) => {
    try {
        const nocache = req.query.nocache === 'true';
        const cacheKey = 'trending';
        
        if (!nocache) {
            let cachedData = cacheGet(cacheKey);
            if (cachedData) {
                return res.json({ success: true, data: cachedData });
            }
        }

        const data = await retryRequest(() => axiosInstance.get('/'));
        const $ = cheerio.load(data.data);
        const animes = [];

        $('.ListAnimeTop li').each((i, el) => {
            const link = $(el).find('a').attr('href') || '';
            const id = link.replace('/anime/', '').trim();
            const imgSrc = $(el).find('img').attr('src') || '';
            const coverUrl = imgSrc.startsWith('http') ? imgSrc : `${BASE_URL}${imgSrc}`;
            
            if (id && id.length > 0) {
                animes.push(normalizeAnime({
                    id,
                    title: $(el).find('.Title').text().trim() || 'Sin título',
                    cover: coverUrl,
                    rating: $(el).find('.Votes').text().trim()
                }));
            }
        });

        if (animes.length === 0) {
            const trendingData = await retryRequest(() => 
                axiosInstance.get('/browse?order=rating&page=1')
            );
            const $trending = cheerio.load(trendingData.data);
            
            $trending('.ListAnimes li').each((i, el) => {
                if (i >= 20) return;
                const link = $trending(el).find('a').attr('href') || '';
                const id = link.replace('/anime/', '').trim();
                const imgSrc = $trending(el).find('img').attr('src') || '';
                const coverUrl = imgSrc.startsWith('http') ? imgSrc : `${BASE_URL}${imgSrc}`;
                
                if (id && id.length > 0) {
                    animes.push(normalizeAnime({
                        id,
                        title: $trending(el).find('.Title').text().trim() || 'Sin título',
                        cover: coverUrl,
                        rating: '9.0'
                    }));
                }
            });
        }

        const deduplicated = deduplicateAnimes(animes);
        if (deduplicated.length === 0) {
            return res.json({ success: true, data: [] });
        }

        cacheSet(cacheKey, deduplicated);
        res.json({ success: true, data: deduplicated });
    } catch (error) {
        res.status(500).json(handleApiError(error, 'GET /api/trending'));
    }
});

app.get('/api/genre/:genre', async (req, res) => {
    try {
        const genre = validateGenre(req.params.genre);
        const page = validatePage(req.query.page);
        const nocache = req.query.nocache === 'true';
        
        if (!genre) {
            return res.status(400).json({ success: false, error: 'Género inválido', data: [] });
        }

        const cacheKey = `genre_${genre}_${page}`;
        if (!nocache) {
            let cachedData = cacheGet(cacheKey);
            if (cachedData) {
                return res.json({ success: true, data: cachedData });
            }
        }

        const data = await retryRequest(() =>
            axiosInstance.get(`/browse?genre[]=${genre}&order=default&page=${page}`)
        );
        
        const $ = cheerio.load(data.data);
        const animes = [];

        $('.ListAnimes li').each((i, el) => {
            const link = $(el).find('a').attr('href') || '';
            const id = link.replace('/anime/', '').trim();
            const imgSrc = $(el).find('img').attr('src') || '';
            const coverUrl = imgSrc.startsWith('http') ? imgSrc : `${BASE_URL}${imgSrc}`;
            const title = $(el).find('h3.Title').text().trim() || $(el).find('.Title').text().trim() || 'Sin título';
            
            if (id && id.length > 0) {
                animes.push(normalizeAnime({
                    id,
                    title,
                    cover: coverUrl,
                    type: $(el).find('.Type').text().trim()
                }));
            }
        });

        const deduplicated = deduplicateAnimes(animes);
        if (deduplicated.length === 0) {
            return res.json({ success: true, data: [] });
        }

        cacheSet(cacheKey, deduplicated);
        res.json({ success: true, data: deduplicated });
    } catch (error) {
        res.status(500).json(handleApiError(error, 'GET /api/genre'));
    }
});

app.get('/api/search', async (req, res) => {
    try {
        const { q } = req.query;
        
        if (!q || typeof q !== 'string' || q.trim().length === 0) {
            return res.status(400).json({ success: false, error: 'Query inválida', data: [] });
        }

        const query = q.trim().substring(0, 100);
        const cacheKey = `search_${query}`;
        
        let cachedData = cacheGet(cacheKey);
        if (cachedData) {
            return res.json({ success: true, data: cachedData });
        }

        const data = await retryRequest(() =>
            axiosInstance.get(`/browse?q=${encodeURIComponent(query)}`)
        );
        
        const $ = cheerio.load(data.data);
        const animes = [];

        $('.ListAnimes li').each((i, el) => {
            const link = $(el).find('a').attr('href') || '';
            const id = link.replace('/anime/', '').trim();
            const imgSrc = $(el).find('img').attr('src') || '';
            const coverUrl = imgSrc.startsWith('http') ? imgSrc : `${BASE_URL}${imgSrc}`;
            const title = $(el).find('h3.Title').text().trim() || $(el).find('.Title').text().trim() || 'Sin título';
            
            if (id && id.length > 0) {
                animes.push(normalizeAnime({
                    id,
                    title,
                    cover: coverUrl,
                    type: $(el).find('.Type').text().trim()
                }));
            }
        });

        const deduplicated = deduplicateAnimes(animes);
        if (deduplicated.length === 0) {
            return res.json({ success: true, data: [] });
        }

        cacheSet(cacheKey, deduplicated);
        res.json({ success: true, data: deduplicated });
    } catch (error) {
        res.status(500).json(handleApiError(error, 'GET /api/search'));
    }
});

app.get('/api/info/:id', async (req, res) => {
    try {
        const { id } = req.params;
        
        if (!id || typeof id !== 'string' || id.length === 0) {
            return res.status(400).json({ success: false, error: 'ID inválido', data: null });
        }

        const cleanId = id.replace(/\//g, '').substring(0, 100);
        const cacheKey = `info_${cleanId}`;
        
        let cachedData = cacheGet(cacheKey);
        if (cachedData) {
            return res.json({ success: true, data: cachedData });
        }

        const data = await retryRequest(() =>
            axiosInstance.get(`/anime/${cleanId}`)
        );
        
        const $ = cheerio.load(data.data);
        const episodes = [];
        const scripts = $('script');
        
        scripts.each((i, el) => {
            const contents = $(el).html() || '';
            if (contents.includes('var episodes =')) {
                const match = contents.match(/var episodes\s*=\s*(\[.*?\]);/i);
                if (match) {
                    try {
                        const rawEps = JSON.parse(match[1]);
                        rawEps.forEach(re => {
                            const epNum = Array.isArray(re) ? re[0] : (re.ep || re.numero || re.number);
                            const epId = Array.isArray(re) ? re[1] : (re.id || re.slug);
                            if (epNum !== undefined && epNum !== null) {
                                episodes.push(normalizeEpisode({ number: epNum, id: epId }));
                            }
                        });
                    } catch (err) {
                        console.error('[API] Error parseando episodios:', err.message);
                    }
                }
            }
        });

        const genres = [];
        $('.Nvgnrs a').each((i, el) => {
            const g = $(el).text().trim();
            if (g) genres.push(g.substring(0, 50));
        });

        let coverUrl = '';
        const coverImg = $('.AnimeCover img').attr('src');
        if (coverImg) {
            coverUrl = coverImg.startsWith('http') ? coverImg : `${BASE_URL}${coverImg}`;
        }
        if (!coverUrl) {
            const altImg = $('img[alt*="Cover"], img[alt*="cover"]').first().attr('src');
            if (altImg) {
                coverUrl = altImg.startsWith('http') ? altImg : `${BASE_URL}${altImg}`;
            }
        }
        if (!coverUrl) {
            const metaImage = pickMetaContent($, [
                'meta[property="og:image"]',
                'meta[name="twitter:image"]',
                'meta[property="og:image:secure_url"]'
            ]);
            if (metaImage) {
                coverUrl = metaImage.startsWith('http') ? metaImage : `${BASE_URL}${metaImage}`;
            }
        }

        const titleText = pickFirstText($, [
            'h1.Title',
            '.Ficha.fcont .Title',
            '.Ficha.fcont h2',
            '.container .Title',
            'h1',
            '.AnimeName',
            '.Title'
        ], '') || pickMetaContent($, [
            'meta[property="og:title"]',
            'meta[name="twitter:title"]',
            'meta[name="title"]'
        ], 'Sin título') || $('title').text().replace(/\s*\|.*$/, '').trim() || 'Sin título';

        const info = {
            id: cleanId,
            title: titleText,
            cover: coverUrl,
            synopsis: $('.Description p').text().trim() || 'Sin sinopsis',
            status: $('.AnmStts span').text().trim() || 'Desconocido',
            genres: genres.slice(0, 10),
            episodes: episodes.reverse().slice(0, 500)
        };

        cacheSet(cacheKey, info);
        res.json({ success: true, data: info });
    } catch (error) {
        res.status(500).json(handleApiError(error, 'GET /api/info'));
    }
});

app.get('/api/video/:id/:cap', async (req, res) => {
    try {
        let { id, cap } = req.params;
        
        if (!id || !cap) {
            return res.status(400).json({ success: false, error: 'Parámetros inválidos', data: null });
        }

        const cleanSlug = id.replace(/\//g, '').substring(0, 100);
        const cleanCap = cap.replace(/\D/g, '').substring(0, 10);

        if (!cleanCap) {
            return res.status(400).json({ success: false, error: 'Capítulo inválido', data: null });
        }

        const cacheKey = `video_${cleanSlug}_${cleanCap}`;
        let cachedData = cacheGet(cacheKey);
        if (cachedData) {
            return res.json({ success: true, data: cachedData });
        }

        const data = await retryRequest(() =>
            axiosInstance.get(`/ver/${cleanSlug}-${cleanCap}`)
        );
        
        const $ = cheerio.load(data.data);
        let servers = [];
        const scripts = $('script');
        
        scripts.each((i, el) => {
            const scriptData = $(el).html() || '';
            if (scriptData.includes('var videos =')) {
                const match = scriptData.match(/var videos\s*=\s*(\{.*?\});/i);
                if (match && match[1]) {
                    try {
                        const videoData = JSON.parse(match[1]);
                        if (videoData.SUB && Array.isArray(videoData.SUB)) {
                            servers = videoData.SUB
                                .map(s => ({
                                    name: (s.title || s.server || 'Servidor').substring(0, 50),
                                    url: s.code && s.code.includes('http') 
                                        ? s.code 
                                        : `https://streamwish.to/e/${s.code || ''}`,
                                    priority: s.priority || 0
                                }))
                                .filter(s => s.url && s.url.length > 10)
                                .sort((a, b) => b.priority - a.priority)
                                .slice(0, 10);
                        }
                    } catch (err) {
                        console.error('[API] Error parseando videos:', err.message);
                    }
                }
            }
        });

        if (servers.length === 0) {
            return res.status(404).json({ success: false, error: 'Video no disponible', data: null });
        }

        const result = { servers };
        cacheSet(cacheKey, result);
        res.json({ success: true, data: result });
    } catch (error) {
        res.status(500).json(handleApiError(error, 'GET /api/video'));
    }
});

app.get('/api/health', (req, res) => {
    res.json({ success: true, status: 'online', cached_items: cache.size });
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`[AnimeSAO Pro] Servidor listo en puerto ${PORT}`);
    console.log(`[AnimeSAO Pro] Cache dinámico habilitado`);
});
