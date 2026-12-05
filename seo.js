// SEO: lo que Google (y Bing, WhatsApp, Facebook…) lee de la tienda.
//  - etiquetas de cada página: <title>, description, canonical, Open Graph y datos estructurados (JSON-LD)
//  - robots.txt y sitemap.xml generados con el catálogo real
//  - dirección limpia de cada beat: /beat/ID-titulo (la vieja /?pista=ID sigue funcionando)
// Variables opcionales (Railway → Variables):
//   SITE_URL                   dominio principal, p. ej. https://zonabeats.com. Si se pone, las demás
//                              direcciones (como la de railway.app) redirigen ahí con 301.
//   GOOGLE_SITE_VERIFICATION   código de Google Search Console (método «etiqueta HTML»)
//   BING_SITE_VERIFICATION     código de Bing Webmaster Tools
'use strict';

const SITE_URL = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
const NOMBRE = 'Zona Beats';
const DESCRIPCION_TIENDA = 'Compra beats con licencia para monetizar: trap, reguetón, drill, R&B y más. ' +
  'Escucha gratis, elige tu licencia (WAV, MP3, STEMS o exclusiva) y descarga al instante. Productores: vende tus beats.';

function escAttr(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escXml(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
// JSON dentro de <script>: «</» y los separadores de línea raros no pueden cortar el bloque
function jsonLd(obj) {
  return '<script type="application/ld+json">' +
    JSON.stringify(obj).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16)) +
    '</script>';
}
function recortar(t, n) {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s;
}
// «Flow State (Remix)» → «flow-state-remix»
function slug(t) {
  return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'beat';
}
const urlBeat = (base, t) => `${base}/beat/${t.id}-${slug(t.title)}`;
const urlProductor = (base, id) => `${base}/productor/${id}`;
const isoDuracion = (s) => { s = Math.round(Number(s) || 0); return s > 0 ? `PT${Math.floor(s / 60)}M${s % 60}S` : undefined; };
const fechaIso = (f) => { const d = new Date(String(f || '').replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(f)) ? '' : 'Z')); return isNaN(d) ? undefined : d.toISOString(); };

// Dirección pública: SITE_URL si está puesta; si no, la del pedido (detrás del proxy de Railway)
function baseUrl(req) {
  if (SITE_URL) return SITE_URL;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  return `${proto}://${host}`;
}

// Con SITE_URL, cualquier otra dirección (p. ej. zona-beats2.up.railway.app) manda a la principal con 301:
// así Google junta todo en un solo dominio. Solo páginas (GET/HEAD fuera de /api): los pagos, webhooks
// y descargas siguen funcionando en la dirección vieja.
function redireccionCanonica(req, pathname, search) {
  if (!SITE_URL || !['GET', 'HEAD'].includes(req.method) || pathname.startsWith('/api/')) return null;
  let principal;
  try { principal = new URL(SITE_URL); } catch { return null; }
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!host || host === principal.host.toLowerCase() || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return null;
  return SITE_URL + pathname + (search || '');
}

function crear(db, h) {
  // h: ayudantes del servidor { coverExiste(track), avatarProductorExiste(p), avatarTiendaExiste(), preciosVenta(track) }

  // ---------- Etiquetas de la página ----------
  function etiquetas(req, query, ruta) {
    const base = baseUrl(req);
    const perfil = db.prepare('SELECT artist_name, bio FROM profile WHERE id = 1').get() || {};
    const nombreTienda = perfil.artist_name && perfil.artist_name !== NOMBRE ? `${perfil.artist_name} · ${NOMBRE}` : NOMBRE;
    let titulo = `${NOMBRE} · Beats con licencia para artistas y productores`;
    let descripcion = perfil.bio ? recortar(perfil.bio, 110) + ' · ' + recortar(DESCRIPCION_TIENDA, 100) : DESCRIPCION_TIENDA;
    let canonica = `${base}/`;
    let imagen = h.avatarTiendaExiste() ? `${base}/api/avatar?s=600` : `${base}/favicon.svg`;
    let ogType = 'website';
    let noindex = false;
    const datos = [];

    const organizacion = {
      '@type': 'Organization', '@id': `${base}/#org`, name: nombreTienda, url: `${base}/`,
      logo: `${base}/favicon.svg`, ...(h.avatarTiendaExiste() ? { image: `${base}/api/avatar?s=600` } : {}),
    };
    const sitio = { '@type': 'WebSite', '@id': `${base}/#web`, name: NOMBRE, url: `${base}/`, inLanguage: 'es', publisher: { '@id': `${base}/#org` } };

    const idProd = Number(query && query.get('productor'));
    const idPista = Number(query && query.get('pista'));

    if (idPista) {
      const t = db.prepare(`SELECT t.*, p.name as producer_name, p.active as p_active, p.approved as p_approved
                            FROM tracks t LEFT JOIN producers p ON p.id = t.producer_id WHERE t.id = ?`).get(idPista);
      const visible = t && t.approval_status === 'approved' && (!t.producer_id || (t.p_active && t.p_approved));
      if (visible) {
        const autor = t.producer_name || perfil.artist_name || NOMBRE;
        const tipo = t.is_pack ? 'Sample Pack' : 'Beat';
        titulo = `${t.title} · ${tipo}${t.genre ? ' de ' + t.genre : ''} prod. ${autor} | ${NOMBRE}`;
        descripcion = recortar(t.description, 90) || `${tipo}${t.genre ? ' de ' + t.genre : ''} producido por ${autor}.`;
        descripcion = recortar(descripcion + (t.sold ? ' Vendido en exclusiva.' : ' Escúchalo gratis y compra la licencia en Zona Beats: descarga al instante.'), 160);
        canonica = urlBeat(base, t);
        if (h.coverExiste(t)) imagen = `${base}/api/cover/${t.id}?s=600`;
        ogType = 'music.song';
        const precios = t.sold || t.is_playlist ? [] : h.preciosVenta(t);
        const resenas = h.resenas(t.id);
        const grabacion = {
          // Product solo con portada real: Google pide imagen para mostrar el precio en los resultados
          '@type': h.coverExiste(t) ? ['MusicRecording', 'Product'] : 'MusicRecording', '@id': `${canonica}#beat`, name: t.title, url: canonica,
          description: descripcion, image: imagen, genre: t.genre || undefined, duration: isoDuracion(t.duration_seconds),
          datePublished: fechaIso(t.created_at), inLanguage: 'es',
          byArtist: t.producer_id ? { '@type': 'Person', name: autor, url: urlProductor(base, t.producer_id) } : { '@id': `${base}/#org` },
          ...(h.coverExiste(t) ? { brand: { '@type': 'Brand', name: autor } } : {}),
          ...(precios.length && h.coverExiste(t) ? {
            offers: {
              '@type': 'AggregateOffer', priceCurrency: 'CUP', lowPrice: Math.min(...precios), highPrice: Math.max(...precios),
              offerCount: precios.length, availability: 'https://schema.org/InStock', url: canonica,
              seller: { '@id': `${base}/#org` },
            },
          } : {}),
          ...(resenas.total && h.coverExiste(t) ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: resenas.promedio, reviewCount: resenas.total, bestRating: 5, worstRating: 1 } } : {}),
        };
        datos.push(grabacion, {
          '@type': 'BreadcrumbList', itemListElement: [
            { '@type': 'ListItem', position: 1, name: NOMBRE, item: `${base}/` },
            ...(t.producer_id ? [{ '@type': 'ListItem', position: 2, name: autor, item: urlProductor(base, t.producer_id) }] : []),
            { '@type': 'ListItem', position: t.producer_id ? 3 : 2, name: t.title, item: canonica },
          ],
        });
      } else {
        noindex = true; // beat borrado, oculto o en revisión: que no quede en Google
      }
    } else if (idProd) {
      const p = db.prepare('SELECT id, name, bio, avatar_filename, created_at FROM producers WHERE id = ? AND approved = 1 AND active = 1').get(idProd);
      if (p) {
        const beats = db.prepare(`SELECT id, title, genre FROM tracks WHERE producer_id = ? AND approval_status = 'approved'
                                  AND sold = 0 AND is_pack = 0 AND is_playlist = 0 ORDER BY created_at DESC LIMIT 50`).all(p.id);
        const generos = [...new Set(beats.map(b => b.genre).filter(Boolean))].slice(0, 3);
        titulo = `${p.name} · Beats${generos.length ? ' de ' + generos.join(', ') : ''} | ${NOMBRE}`;
        descripcion = recortar((p.bio ? recortar(p.bio, 100) + ' · ' : `Productor en ${NOMBRE}. `) +
          `${beats.length} beat${beats.length === 1 ? '' : 's'} a la venta con licencia para monetizar.`, 160);
        canonica = urlProductor(base, p.id);
        if (h.avatarProductorExiste(p)) imagen = `${base}/api/producer/avatar/${p.id}?s=600`;
        ogType = 'profile';
        datos.push({
          '@type': 'ProfilePage', '@id': `${canonica}#pagina`, url: canonica, name: titulo, inLanguage: 'es',
          dateCreated: fechaIso(p.created_at),
          mainEntity: {
            '@type': 'Person', name: p.name, url: canonica, description: p.bio ? recortar(p.bio, 300) : undefined,
            image: h.avatarProductorExiste(p) ? imagen : undefined, jobTitle: 'Productor musical',
          },
        }, {
          '@type': 'ItemList', name: `Beats de ${p.name}`,
          itemListElement: beats.map((b, i) => ({ '@type': 'ListItem', position: i + 1, url: urlBeat(base, b), name: b.title })),
        });
      } else {
        noindex = true;
      }
    } else {
      // Portada: tienda + buscador interno (Google puede mostrar la caja de búsqueda del sitio)
      sitio.potentialAction = { '@type': 'SearchAction', target: { '@type': 'EntryPoint', urlTemplate: `${base}/?q={search_term_string}` }, 'query-input': 'required name=search_term_string' };
    }
    if (ruta === 'no-existe') noindex = true;

    datos.unshift(organizacion, sitio);
    const metas = [
      `<meta name="description" content="${escAttr(descripcion)}">`,
      `<link rel="canonical" href="${escAttr(canonica)}">`,
      `<meta name="robots" content="${noindex ? 'noindex, follow' : 'index, follow, max-image-preview:large, max-snippet:-1'}">`,
      process.env.GOOGLE_SITE_VERIFICATION ? `<meta name="google-site-verification" content="${escAttr(process.env.GOOGLE_SITE_VERIFICATION)}">` : '',
      process.env.BING_SITE_VERIFICATION ? `<meta name="msvalidate.01" content="${escAttr(process.env.BING_SITE_VERIFICATION)}">` : '',
      `<meta property="og:site_name" content="${escAttr(NOMBRE)}">`,
      `<meta property="og:locale" content="es_ES">`,
      `<meta property="og:type" content="${ogType}">`,
      `<meta property="og:title" content="${escAttr(titulo)}">`,
      `<meta property="og:description" content="${escAttr(descripcion)}">`,
      `<meta property="og:url" content="${escAttr(canonica)}">`,
      `<meta property="og:image" content="${escAttr(imagen)}">`,
      `<meta property="og:image:alt" content="${escAttr(titulo)}">`,
      `<meta name="twitter:card" content="summary_large_image">`,
      `<meta name="twitter:title" content="${escAttr(titulo)}">`,
      `<meta name="twitter:description" content="${escAttr(descripcion)}">`,
      `<meta name="twitter:image" content="${escAttr(imagen)}">`,
      jsonLd({ '@context': 'https://schema.org', '@graph': datos }),
    ].filter(Boolean).join('\n');
    return { titulo, metas };
  }

  function aplicar(html, req, query, ruta) {
    const { titulo, metas } = etiquetas(req, query, ruta);
    return html.replace(/<title>[^<]*<\/title>/, `<title>${escAttr(titulo)}</title>`).replace('<!--OG-->', metas);
  }

  // ---------- robots.txt ----------
  // /api/ no se bloquea entero: Google necesita /api/tracks, portadas y previews para ver la tienda como un visitante.
  function robots(req) {
    const base = baseUrl(req);
    return [
      'User-agent: *',
      'Allow: /',
      'Disallow: /admin',
      'Disallow: /api/admin/',
      'Disallow: /api/producer/',
      'Allow: /api/producer/avatar/',
      'Disallow: /api/purchase/',
      'Disallow: /api/orders',
      'Disallow: /api/uploads',
      'Disallow: /api/download',
      'Disallow: /api/pagos/',
      'Disallow: /*?pago=',
      'Disallow: /*?compra=',
      '',
      `Sitemap: ${base}/sitemap.xml`,
      '',
    ].join('\n');
  }

  // ---------- sitemap.xml (con imágenes) ----------
  function sitemap(req) {
    const base = baseUrl(req);
    const urls = [];
    const ultimo = db.prepare("SELECT MAX(created_at) as f FROM tracks WHERE approval_status = 'approved'").get().f;
    urls.push({ loc: `${base}/`, lastmod: fechaIso(ultimo), changefreq: 'daily', priority: '1.0' });
    urls.push({ loc: `${base}/productores`, changefreq: 'monthly', priority: '0.6' });
    for (const p of db.prepare(`SELECT p.id, p.name, p.avatar_filename, MAX(t.created_at) as ultimo FROM producers p
                                LEFT JOIN tracks t ON t.producer_id = p.id AND t.approval_status = 'approved'
                                WHERE p.approved = 1 AND p.active = 1 GROUP BY p.id`).all()) {
      urls.push({
        loc: urlProductor(base, p.id), lastmod: fechaIso(p.ultimo), changefreq: 'weekly', priority: '0.7',
        imagen: h.avatarProductorExiste(p) ? { loc: `${base}/api/producer/avatar/${p.id}?s=600`, titulo: p.name } : null,
      });
    }
    for (const t of db.prepare(`SELECT t.id, t.title, t.cover_filename, t.created_at, t.sold FROM tracks t
                                LEFT JOIN producers p ON p.id = t.producer_id
                                WHERE t.approval_status = 'approved' AND (t.producer_id IS NULL OR (p.active = 1 AND p.approved = 1))
                                ORDER BY t.created_at DESC LIMIT 45000`).all()) {
      urls.push({
        loc: urlBeat(base, t), lastmod: fechaIso(t.created_at), changefreq: t.sold ? 'yearly' : 'weekly', priority: t.sold ? '0.4' : '0.8',
        imagen: h.coverExiste(t) ? { loc: `${base}/api/cover/${t.id}?s=600`, titulo: t.title } : null,
      });
    }
    urls.push({ loc: `${base}/terminos`, changefreq: 'yearly', priority: '0.2' });
    urls.push({ loc: `${base}/privacidad`, changefreq: 'yearly', priority: '0.2' });
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' +
      urls.map(u => '  <url><loc>' + escXml(u.loc) + '</loc>' +
        (u.lastmod ? '<lastmod>' + u.lastmod + '</lastmod>' : '') +
        '<changefreq>' + u.changefreq + '</changefreq><priority>' + u.priority + '</priority>' +
        (u.imagen ? '<image:image><image:loc>' + escXml(u.imagen.loc) + '</image:loc></image:image>' : '') +
        '</url>').join('\n') + '\n</urlset>\n';
  }

  return { aplicar, robots, sitemap };
}

module.exports = { crear, slug, baseUrl, redireccionCanonica };
