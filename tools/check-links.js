#!/usr/bin/env node
/* Static link and reference checker for Bssembler documentation and site pages.
 *
 * Validates:
 *  - Markdown inline/reference links and image targets, including heading
 *    anchors in Markdown targets.
 *  - HTML href/src attributes, including fragment ids in HTML targets.
 *  - Manifest path references (examples/gallery.json, templates/index.json,
 *    testLab/manifest.json).
 *  - That every Markdown document under MD/ is listed in MD/README.md.
 *
 * Usage: node tools/check-links.js
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'bobomb-assets']);
const EXTERNAL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(fullPath, files);
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

function toRel(absPath) {
  return path.relative(ROOT, absPath).replace(/\\/g, '/');
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function stripHtmlComments(html) {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

function stripInlineScripts(html) {
  return stripHtmlComments(html)
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script\s*>)/gi, '$1$2')
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style\s*>)/gi, '$1$2');
}

function collectHtmlAnchors(html) {
  const anchors = new Set();
  const cleaned = stripInlineScripts(html);
  for (const match of cleaned.matchAll(/\b(?:id|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const value = match[1] !== undefined ? match[1] : match[2];
    if (value) anchors.add(value);
  }
  return anchors;
}

function collectHtmlRefs(html) {
  const refs = [];
  const cleaned = stripInlineScripts(html);
  for (const match of cleaned.matchAll(/\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const attr = match[1].toLowerCase();
    const raw = match[2] !== undefined ? match[2] : match[3];
    refs.push({ attr, raw: decodeEntities(raw) });
  }
  return refs;
}

function stripMarkdownCode(markdown) {
  const lines = markdown.split(/\r?\n/);
  const out = [];
  let fenceChar = '';
  for (const line of lines) {
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (!fenceChar) {
        fenceChar = fence[1][0];
      } else if (fence[1][0] === fenceChar) {
        fenceChar = '';
      }
      out.push('');
      continue;
    }
    if (fenceChar) {
      out.push('');
      continue;
    }
    out.push(line.replace(/(`+)[^`]*?\1/g, (match) => ' '.repeat(match.length)));
  }
  return out.join('\n').replace(/<!--[\s\S]*?-->/g, '');
}

function slugifyHeading(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

function collectMarkdownAnchors(markdown) {
  const anchors = new Set();
  const seen = new Map();
  const cleaned = stripMarkdownCode(markdown);
  for (const match of cleaned.matchAll(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = slugifyHeading(match[1]);
    if (!base) continue;
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  for (const match of cleaned.matchAll(/<a\b[^>]*\b(?:id|name)\s*=\s*["']([^"']+)["']/gi)) {
    anchors.add(match[1]);
  }
  return anchors;
}

function extractMarkdownLinks(markdown) {
  const links = [];
  const cleaned = stripMarkdownCode(markdown);
  for (const match of cleaned.matchAll(/!?\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
    let target = match[1].trim();
    if (target.startsWith('<')) {
      const end = target.indexOf('>');
      if (end !== -1) target = target.slice(1, end);
    } else {
      const title = target.match(/^(\S+)\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/);
      if (title) target = title[1];
    }
    links.push({ target: target.trim(), source: 'inline' });
  }
  for (const match of cleaned.matchAll(/^\s{0,3}\[[^\]\n]+\]:\s*(\S+)/gm)) {
    links.push({ target: match[1].trim().replace(/^<|>$/g, ''), source: 'definition' });
  }
  return links;
}

function splitTarget(raw) {
  const hashIndex = raw.indexOf('#');
  const beforeHash = hashIndex === -1 ? raw : raw.slice(0, hashIndex);
  const rawAnchor = hashIndex === -1 ? '' : raw.slice(hashIndex + 1);
  const queryIndex = beforeHash.indexOf('?');
  const pathPart = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  return { pathPart, anchor: rawAnchor };
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch (error) {
    return text;
  }
}

function isSkippableTarget(raw) {
  const target = raw.trim();
  if (!target || target === '#') return true;
  if (EXTERNAL_RE.test(target)) return true;
  if (/^(?:mailto|tel|data|javascript|blob|about):/i.test(target)) return true;
  if (target.includes('{{') || target.includes('${')) return true;
  return false;
}

function resolveLocalPath(fromFile, pathPart) {
  const decoded = safeDecode(pathPart);
  const base = decoded.startsWith('/')
    ? path.join(ROOT, decoded.replace(/^\/+/, ''))
    : path.resolve(path.dirname(fromFile), decoded);
  const normalizedRoot = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
  const withinRoot = base === ROOT || base.startsWith(normalizedRoot);
  return { targetPath: base, withinRoot };
}

function checkLinks() {
  const failures = [];
  let checks = 0;
  const summary = {
    markdownFiles: 0,
    htmlFiles: 0,
    linksChecked: 0,
    anchorsChecked: 0,
    manifestRefs: 0,
  };
  const ok = (condition, message) => {
    checks++;
    if (!condition) failures.push(message);
    return condition;
  };

  const allFiles = walk(ROOT);
  const markdownFiles = allFiles.filter((file) => file.endsWith('.md'));
  const htmlFiles = allFiles.filter((file) => /\.html?$/i.test(file));

  const anchorCache = new Map();
  const getAnchors = (absPath) => {
    if (anchorCache.has(absPath)) return anchorCache.get(absPath);
    let anchors = new Set();
    try {
      const text = fs.readFileSync(absPath, 'utf8');
      if (absPath.endsWith('.md')) anchors = collectMarkdownAnchors(text);
      else if (/\.html?$/i.test(absPath)) anchors = collectHtmlAnchors(text);
    } catch (error) {
      anchors = new Set();
    }
    anchorCache.set(absPath, anchors);
    return anchors;
  };

  const verifyTarget = (fromFile, rawTarget, label) => {
    if (isSkippableTarget(rawTarget)) return;
    const { pathPart, anchor } = splitTarget(rawTarget.trim());
    const fromRel = toRel(fromFile);
    let targetFile = fromFile;
    if (pathPart) {
      const { targetPath, withinRoot } = resolveLocalPath(fromFile, pathPart);
      if (!ok(withinRoot, `${fromRel}: ${label} escapes the repository: ${rawTarget}`)) return;
      targetFile = targetPath;
      if (!ok(fs.existsSync(targetPath), `${fromRel}: missing ${label} target: ${rawTarget}`)) return;
      const stat = fs.statSync(targetPath);
      if (stat.isDirectory()) return;
    }
    if (!anchor) return;
    summary.anchorsChecked++;
    const stats = fs.existsSync(targetFile) ? fs.statSync(targetFile) : null;
    if (!stats || !stats.isFile()) return;
    if (!/\.(?:md|html?)$/i.test(targetFile)) return;
    const anchors = getAnchors(targetFile);
    const decodedAnchor = safeDecode(anchor);
    ok(
      anchors.has(decodedAnchor) || anchors.has(decodedAnchor.toLowerCase()),
      `${fromRel}: missing ${label} anchor "#${anchor}" in ${toRel(targetFile)}`,
    );
  };

  for (const file of markdownFiles) {
    summary.markdownFiles++;
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      failures.push(`${toRel(file)}: ${error.message}`);
      continue;
    }
    for (const link of extractMarkdownLinks(text)) {
      if (isSkippableTarget(link.target)) continue;
      summary.linksChecked++;
      verifyTarget(file, link.target, `link (${link.source})`);
    }
  }

  for (const file of htmlFiles) {
    summary.htmlFiles++;
    let html = '';
    try {
      html = fs.readFileSync(file, 'utf8');
    } catch (error) {
      failures.push(`${toRel(file)}: ${error.message}`);
      continue;
    }
    for (const ref of collectHtmlRefs(html)) {
      if (isSkippableTarget(ref.raw)) continue;
      summary.linksChecked++;
      verifyTarget(file, ref.raw, `${ref.attr} reference`);
    }
  }

  const checkManifest = (relPath, baseDir, items, label) => {
    const manifestPath = path.join(ROOT, relPath);
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      failures.push(`${relPath}: ${error.message}`);
      return;
    }
    const array = items(manifest);
    if (!ok(Array.isArray(array), `${relPath}: expected an array of manifest entries`)) return;
    const seenIds = new Set();
    for (const entry of array) {
      const id = entry && entry.id;
      if (id) ok(!seenIds.has(id), `${relPath}: duplicate id "${id}"`);
      if (id) seenIds.add(id);
      for (const field of ['file', 'thumbnail', 'rom', 'romFile']) {
        const value = entry && entry[field];
        if (typeof value !== 'string' || !value.trim()) continue;
        if (isSkippableTarget(value)) continue;
        summary.manifestRefs++;
        const targetPath = path.resolve(path.join(ROOT, baseDir), value);
        const normalizedRoot = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
        const withinRoot = targetPath === ROOT || targetPath.startsWith(normalizedRoot);
        ok(withinRoot, `${relPath}: entry ${id || label} field ${field} escapes the repository: ${value}`);
        if (withinRoot) {
          ok(fs.existsSync(targetPath), `${relPath}: entry ${id || label} missing ${field}: ${value}`);
        }
      }
    }
  };

  checkManifest('examples/gallery.json', 'examples', (data) => data.items, 'gallery');
  checkManifest('templates/index.json', 'templates', (data) => data.templates, 'template');
  checkManifest('testLab/manifest.json', 'testLab', (data) => data.cases, 'case');

  const mdDir = path.join(ROOT, 'MD');
  const indexFile = path.join(mdDir, 'README.md');
  if (fs.existsSync(indexFile)) {
    const indexText = fs.readFileSync(indexFile, 'utf8');
    const indexed = new Set();
    for (const link of extractMarkdownLinks(indexText)) {
      if (isSkippableTarget(link.target)) continue;
      const { pathPart } = splitTarget(link.target);
      if (!pathPart) continue;
      const { targetPath, withinRoot } = resolveLocalPath(indexFile, pathPart);
      if (withinRoot) indexed.add(path.resolve(targetPath));
    }
    for (const doc of markdownFiles) {
      if (!doc.startsWith(mdDir + path.sep)) continue;
      if (path.resolve(doc) === path.resolve(indexFile)) continue;
      ok(indexed.has(path.resolve(doc)), `MD/README.md: missing index entry for ${toRel(doc)}`);
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    checks,
    summary,
  };
}

if (require.main === module) {
  const result = checkLinks();
  if (result.ok) {
    console.log(
      `Links OK: ${result.checks} checks (${result.summary.markdownFiles} Markdown files, ` +
        `${result.summary.htmlFiles} HTML files, ${result.summary.linksChecked} links, ` +
        `${result.summary.anchorsChecked} anchors, ${result.summary.manifestRefs} manifest refs).`,
    );
  } else {
    console.log(`Links FAILED: ${result.failures.length} of ${result.checks} checks failed:`);
    for (const failure of result.failures) console.log(`  - ${failure}`);
    process.exitCode = 1;
  }
}

module.exports = { checkLinks };
