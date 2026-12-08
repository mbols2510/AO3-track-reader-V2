import * as cheerio from 'cheerio';
import { zipSync, strToU8 } from 'fflate';
import { createHash } from 'node:crypto';
import { renderCover } from './cover.ts';

/**
 * Converts the HTML that AO3 serves for "Download → HTML" into an EPUB (cover, title page,
 * one file per chapter, table of contents, tags and series as metadata).
 */

export interface FetchedImage { data: Uint8Array; type: string }
export type ImageFetcher = (url: string) => Promise<FetchedImage | null>;

export interface BuildOptions {
  /** Series the work belongs to (from the tracker's cache); falls back to what the HTML says. */
  series?: { title: string; part: number | null } | null;
  /** Fetches images embedded in the work; images that can't be fetched are dropped. */
  fetchImage?: ImageFetcher;
  /** Work id, if known, for a stable book identifier. */
  workId?: number;
}

export interface BuiltBook {
  epub: Uint8Array;
  title: string;
  authors: string[];
  series: { title: string; part: number | null } | null;
  workId: number | null;
  chapters: number;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const slug = (n: number, w = 3) => String(n).padStart(w, '0');

const LANG: Record<string, string> = {
  english: 'en', deutsch: 'de', français: 'fr', francais: 'fr', español: 'es', espanol: 'es', italiano: 'it', português: 'pt', 'português brasileiro': 'pt-BR',
  русский: 'ru', 中文: 'zh', '中文-普通话 國語': 'zh', 日本語: 'ja', 한국어: 'ko', nederlands: 'nl', polski: 'pl', svenska: 'sv', suomi: 'fi', 'bahasa indonesia': 'id', türkçe: 'tr',
};
const MEDIA: Record<string, string> = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' };

/** Serialise a cheerio selection as well-formed XHTML, with scripts and event handlers removed. */
function xhtml($: cheerio.CheerioAPI, el: cheerio.Cheerio<any>): string {
  const copy = el.clone();
  copy.find('script, style, iframe, object, embed, audio, video, form, link, meta').remove();
  copy.find('*').each((_, n) => {
    const attribs = (n as { attribs?: Record<string, string> }).attribs;
    if (!attribs) return;
    for (const k of Object.keys(attribs)) if (/^on/i.test(k) || /^(align|bgcolor|border|width|height)$/i.test(k) && (n as { name: string }).name !== 'img') delete attribs[k];
  });
  return selfClose(numericEntities($.xml(copy.contents())));
}

/** Void elements must be self-closed in XHTML. */
const selfClose = (s: string) => s.replace(/<(br|hr|img|input|col|area|base|wbr|source|track)((?:\s[^<>]*?)?)\s*(?<!\/)>/gi, '<$1$2/>');

/** XHTML only knows five named entities; turn every other one (&nbsp;, &hellip;, …) into a numeric reference. */
const decoder = cheerio.load('<p></p>');
function numericEntities(s: string): string {
  return s.replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (m, name: string) => {
    if (/^(amp|lt|gt|quot|apos)$/.test(name)) return m;
    const text = decoder('p').html(m).text();
    return text === m || !text ? m : [...text].map((ch) => `&#${ch.codePointAt(0)};`).join('');
  });
}

interface Chapter { title: string; notes: string; body: string; endNotes: string }

interface Parsed {
  title: string; authors: string[]; workId: number | null; summary: string; notes: string;
  tags: { label: string; values: string[] }[]; language: string; published: string | null; updated: string | null;
  series: { title: string; part: number | null } | null; chapters: Chapter[]; afterword: string; rating: string | null;
}

export function parseAo3Html(html: string): Parsed {
  const $ = cheerio.load(html);
  const preface = $('#preface .meta').first();
  const title = clean(preface.find('h1').first().text()) || clean($('title').first().text()).split(' - ')[0] || 'Untitled';
  const authors = preface.find('.byline a[rel=author]').toArray().map((a) => clean($(a).text()));
  if (!authors.length) {
    const t = clean(preface.find('.byline').first().text()).replace(/^by\s+/i, '');
    authors.push(t || 'Anonymous');
  }
  const workId = Number($('#preface .message a').toArray().map((a) => ($(a).attr('href') ?? '').match(/\/works\/(\d+)/)?.[1]).find(Boolean)) || null;

  const tags: Parsed['tags'] = [];
  let language = 'English', published: string | null = null, updated: string | null = null, rating: string | null = null;
  let series: Parsed['series'] = null;
  preface.find('dl.tags').first().children('dt').each((_, dt) => {
    const label = clean($(dt).text()).replace(/:$/, '');
    const dd = $(dt).next('dd');
    if (/^stats$/i.test(label)) {
      const t = dd.text();
      published = t.match(/Published:\s*(\S+)/)?.[1] ?? null;
      updated = t.match(/(?:Updated|Completed):\s*(\S+)/)?.[1] ?? null;
      return;
    }
    if (/^series$/i.test(label)) {
      const a = dd.find('a').first();
      const part = clean(dd.text()).match(/Part\s+(\d+)/i)?.[1];
      if (a.length) series = { title: clean(a.text()), part: part ? Number(part) : null };
      return;
    }
    const links = dd.find('a').toArray().map((a) => clean($(a).text())).filter(Boolean);
    const values = links.length ? links : [clean(dd.text())].filter(Boolean);
    if (/^language$/i.test(label)) language = values[0] ?? language;
    if (/^rating$/i.test(label)) rating = values[0] ?? null;
    tags.push({ label, values });
  });

  // Summary and notes follow the byline as <p>Summary</p><blockquote>…</blockquote>.
  let summary = '', notes = '';
  preface.find('p').each((_, p) => {
    const t = clean($(p).text());
    const q = $(p).nextAll('blockquote.userstuff').first();
    if (t === 'Summary' && q.length) summary = xhtml($, q);
    else if (t === 'Notes' && q.length) notes = xhtml($, q);
  });

  const chapters: Chapter[] = [];
  let cur: Chapter | null = null;
  $('#chapters').children().each((_, n) => {
    const el = $(n);
    const heading = el.find('h2.heading').first();
    if (el.hasClass('meta') && heading.length && !el.attr('id')?.startsWith('endnotes')) {
      cur = { title: clean(heading.text()), notes: '', body: '', endNotes: '' };
      chapters.push(cur);
      el.find('blockquote.userstuff').each((__, q) => { cur!.notes += `<blockquote>${xhtml($, $(q))}</blockquote>`; });
    } else if (el.hasClass('meta') && el.attr('id')?.startsWith('endnotes')) {
      if (!cur) { cur = { title, notes: '', body: '', endNotes: '' }; chapters.push(cur); }
      el.find('blockquote.userstuff').each((__, q) => { cur!.endNotes += `<blockquote>${xhtml($, $(q))}</blockquote>`; });
    } else if (el.is('div.userstuff') || el.is('div')) {
      if (!cur) { cur = { title, notes: '', body: '', endNotes: '' }; chapters.push(cur); }
      cur.body += xhtml($, el);
    }
  });
  if (!chapters.length) chapters.push({ title, notes: '', body: xhtml($, $('#chapters')), endNotes: '' });
  if (chapters.length === 1 && chapters[0]!.title === title) chapters[0]!.title = title;

  const after = $('#afterword');
  after.find('p.message').remove();
  after.find('h2.toc-heading').remove();
  const afterword = clean(after.text()) ? xhtml($, after) : '';

  return { title, authors, workId, summary, notes, tags, language, published, updated, series, chapters, afterword, rating };
}

/** Download embedded images (bounded concurrency) and rewrite the markup to point at the bundled copies. */
async function embedImages(chapters: Chapter[], fetchImage: ImageFetcher | undefined, files: Record<string, Uint8Array>, manifest: { id: string; href: string; type: string }[]) {
  const urls = new Map<string, string | null>();
  const re = /<img\b[^>]*?\ssrc="([^"]+)"[^>]*>/gi;
  const all = (c: Chapter) => c.notes + c.body + c.endNotes;
  for (const c of chapters) for (const m of all(c).matchAll(re)) urls.set(m[1]!.replace(/&amp;/g, '&'), null);
  const queue = [...urls.keys()];
  let n = 0;
  const work = async () => {
    for (let u = queue.shift(); u !== undefined; u = queue.shift()) {
      try {
        let img: FetchedImage | null = null;
        const dm = u.match(/^data:([^;,]+)(;base64)?,(.*)$/s);
        if (dm) img = { type: dm[1]!, data: dm[2] ? Buffer.from(dm[3]!, 'base64') : Buffer.from(decodeURIComponent(dm[3]!)) };
        else if (/^https?:\/\//i.test(u) && fetchImage) img = await fetchImage(u);
        const ext = img && MEDIA[img.type.toLowerCase().split(';')[0]!];
        if (!img || !ext) continue;
        const name = `img${slug(++n, 4)}.${ext}`;
        files[`OEBPS/images/${name}`] = img.data;
        manifest.push({ id: `img${n}`, href: `images/${name}`, type: img.type.toLowerCase().split(';')[0]! });
        urls.set(u, `images/${name}`);
      } catch { /* an image that fails to load is simply left out */ }
    }
  };
  await Promise.all(Array.from({ length: 4 }, work));
  const rewrite = (s: string) => s.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = tag.match(/\ssrc="([^"]+)"/i)?.[1]?.replace(/&amp;/g, '&');
    const local = src ? urls.get(src) : null;
    if (!local) {
      const alt = tag.match(/\salt="([^"]*)"/i)?.[1];
      return alt ? `<span>${alt}</span>` : '';
    }
    const alt = tag.match(/\salt="([^"]*)"/i)?.[1] ?? '';
    return `<img src="${local}" alt="${alt}"/>`;
  });
  for (const c of chapters) { c.notes = rewrite(c.notes); c.body = rewrite(c.body); c.endNotes = rewrite(c.endNotes); }
}

const CSS = `body { margin: 0 5%; font-family: serif; line-height: 1.4; }
h1, h2, h3 { text-align: center; }
h2 { margin: 1.2em 0 .8em; }
p { margin: 0 0 .8em; }
img { max-width: 100%; height: auto; }
blockquote { margin: 1em 1.5em; }
.byline { text-align: center; }
.summary, .notes { margin: 1.2em 0; }
.tags { margin: 1.5em 0; padding: .8em 1em; border: 1px solid #888; }
.tags dt { font-weight: bold; margin-top: .5em; }
.tags dd { margin: 0 0 0 1em; }
.endnotes { margin-top: 2em; border-top: 1px solid #888; padding-top: .5em; }
.cover { text-align: center; margin: 0; padding: 0; }
.cover img { max-width: 100%; max-height: 100%; }
`;

const xhtmlDoc = (title: string, body: string, lang: string) =>
  `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${lang}" xml:lang="${lang}">\n<head>\n<meta charset="utf-8"/>\n<title>${esc(title)}</title>\n<link rel="stylesheet" type="text/css" href="stylesheet.css"/>\n</head>\n<body>\n${body}\n</body>\n</html>\n`;

/** Stable UUID derived from the work id, so re-downloads replace rather than duplicate the book in a library. */
function bookUuid(workId: number | null, title: string): string {
  const h = createHash('sha1').update(`ao3:${workId ?? title}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export async function htmlToEpub(html: string, opts: BuildOptions = {}): Promise<BuiltBook> {
  const p = parseAo3Html(html);
  const workId = opts.workId ?? p.workId;
  const series = opts.series ?? p.series;
  const lang = LANG[p.language.toLowerCase()] ?? 'en';
  const author = p.authors.join(', ');
  const files: Record<string, Uint8Array> = {};
  const manifest: { id: string; href: string; type: string; props?: string }[] = [];

  await embedImages(p.chapters, opts.fetchImage, files, manifest);

  // --- content documents -------------------------------------------------
  const spine: string[] = [];
  const toc: { title: string; href: string }[] = [];
  const add = (id: string, href: string, title: string, body: string, inToc = true, props = '') => {
    files[`OEBPS/${href}`] = strToU8(xhtmlDoc(title, body, lang));
    manifest.push({ id, href, type: 'application/xhtml+xml', ...(props ? { props } : {}) });
    spine.push(id);
    if (inToc) toc.push({ title, href });
  };

  const png = await renderCover(p.title, author);
  files['OEBPS/cover.png'] = png;
  manifest.push({ id: 'cover-image', href: 'cover.png', type: 'image/png', props: 'cover-image' });
  add('cover', 'cover.xhtml', 'Cover', `<div class="cover"><img src="cover.png" alt="Cover"/></div>`, false);

  const tagRows = p.tags.map((t) => `<dt>${esc(t.label)}:</dt><dd>${esc(t.values.join(', '))}</dd>`).join('');
  add('info', 'info.xhtml', p.title,
    `<h1>${esc(p.title)}</h1><p class="byline">by ${esc(author)}</p>` +
    (series ? `<p class="byline">Part ${series.part ?? '?'} of ${esc(series.title)}</p>` : '') +
    `<dl class="tags">${tagRows}${p.published ? `<dt>Published:</dt><dd>${esc(p.published)}</dd>` : ''}${p.updated ? `<dt>Updated:</dt><dd>${esc(p.updated)}</dd>` : ''}</dl>` +
    (p.summary ? `<div class="summary"><h3>Summary</h3>${p.summary}</div>` : '') +
    (p.notes ? `<div class="notes"><h3>Notes</h3>${p.notes}</div>` : '') +
    (workId ? `<p class="byline">Posted originally on the Archive of Our Own at <a href="https://archiveofourown.org/works/${workId}">https://archiveofourown.org/works/${workId}</a>.</p>` : ''),
    true);
  toc[0]!.title = 'Title page';

  p.chapters.forEach((c, i) => {
    const multi = p.chapters.length > 1;
    add(`ch${i + 1}`, `chapter_${slug(i + 1)}.xhtml`, c.title || `Chapter ${i + 1}`,
      (multi ? `<h2>${esc(c.title || `Chapter ${i + 1}`)}</h2>` : '') +
      (c.notes ? `<div class="notes"><h3>Chapter Notes</h3>${c.notes}</div>` : '') +
      `<div class="userstuff">${c.body}</div>` +
      (c.endNotes ? `<div class="endnotes"><h3>Chapter End Notes</h3>${c.endNotes}</div>` : ''));
  });
  if (p.afterword) add('afterword', 'afterword.xhtml', 'Afterword', `<h2>Afterword</h2>${p.afterword}`);

  // --- navigation ---------------------------------------------------------
  const uuid = bookUuid(workId, p.title);
  files['OEBPS/nav.xhtml'] = strToU8(
    `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${lang}" xml:lang="${lang}"><head><meta charset="utf-8"/><title>Contents</title></head><body>` +
    `<nav epub:type="toc" id="toc"><h1>Contents</h1><ol>${toc.map((t) => `<li><a href="${t.href}">${esc(t.title)}</a></li>`).join('')}</ol></nav>` +
    `<nav epub:type="landmarks" hidden="hidden"><ol><li><a epub:type="cover" href="cover.xhtml">Cover</a></li><li><a epub:type="bodymatter" href="${toc[0]!.href}">Start</a></li></ol></nav></body></html>\n`);
  manifest.push({ id: 'nav', href: 'nav.xhtml', type: 'application/xhtml+xml', props: 'nav' });
  files['OEBPS/toc.ncx'] = strToU8(
    `<?xml version="1.0" encoding="utf-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="urn:uuid:${uuid}"/><meta name="dtb:depth" content="1"/><meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>` +
    `<docTitle><text>${esc(p.title)}</text></docTitle><navMap>${toc.map((t, i) => `<navPoint id="np${i + 1}" playOrder="${i + 1}"><navLabel><text>${esc(t.title)}</text></navLabel><content src="${t.href}"/></navPoint>`).join('')}</navMap></ncx>\n`);
  manifest.push({ id: 'ncx', href: 'toc.ncx', type: 'application/x-dtbncx+xml' });
  files['OEBPS/stylesheet.css'] = strToU8(CSS);
  manifest.push({ id: 'css', href: 'stylesheet.css', type: 'text/css' });

  // --- package document ---------------------------------------------------
  const plain = (h: string) => clean(cheerio.load(`<div>${h}</div>`).text());
  const date = (p.updated ?? p.published ?? '').slice(0, 10);
  const subjects = ['Fanworks', ...p.tags.filter((t) => !/^(language|collections?)$/i.test(t.label)).flatMap((t) => t.values)];
  const meta = [
    `<dc:title>${esc(p.title)}</dc:title>`,
    ...p.authors.map((a) => `<dc:creator opf:role="aut">${esc(a)}</dc:creator>`),
    `<dc:publisher>Archive of Our Own</dc:publisher>`,
    ...(p.summary ? [`<dc:description>${esc(plain(p.summary))}</dc:description>`] : []),
    ...(date ? [`<dc:date>${date}</dc:date>`] : []),
    `<dc:language>${lang}</dc:language>`,
    `<dc:identifier id="uid">urn:uuid:${uuid}</dc:identifier>`,
    ...(workId ? [`<dc:source>https://archiveofourown.org/works/${workId}</dc:source>`] : []),
    ...[...new Set(subjects)].map((s) => `<dc:subject>${esc(s)}</dc:subject>`),
    ...(series ? [
      `<meta name="calibre:series" content="${esc(series.title)}"/>`,
      ...(series.part != null ? [`<meta name="calibre:series_index" content="${series.part}"/>`] : []),
      `<meta property="belongs-to-collection" id="series1">${esc(series.title)}</meta>`,
      `<meta refines="#series1" property="collection-type">series</meta>`,
      ...(series.part != null ? [`<meta refines="#series1" property="group-position">${series.part}</meta>`] : []),
    ] : []),
    `<meta name="cover" content="cover-image"/>`,
    `<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>`,
  ];
  files['OEBPS/content.opf'] = strToU8(
    `<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="${lang}">` +
    `<metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">${meta.join('')}</metadata>` +
    `<manifest>${manifest.map((m) => `<item id="${m.id}" href="${m.href}" media-type="${m.type}"${m.props ? ` properties="${m.props}"` : ''}/>`).join('')}</manifest>` +
    `<spine toc="ncx">${spine.map((id) => `<itemref idref="${id}"/>`).join('')}</spine>` +
    `<guide><reference type="cover" title="Cover" href="cover.xhtml"/></guide></package>\n`);
  files['META-INF/container.xml'] = strToU8(
    `<?xml version="1.0"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>\n`);

  // The mimetype entry must come first and be stored uncompressed.
  const zipInput: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = { mimetype: [strToU8('application/epub+zip'), { level: 0 }] };
  for (const [k, v] of Object.entries(files)) zipInput[k] = v;
  const epub = zipSync(zipInput as Parameters<typeof zipSync>[0], { level: 6 });
  return { epub, title: p.title, authors: p.authors, series, workId, chapters: p.chapters.length };
}
