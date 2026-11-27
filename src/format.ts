export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

const MEDIA_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|pdf|docx?|xlsx?|pptx?|txt|md|zip|tar|gz|json|csv|py|js|ts|rs|go|sh)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;

export interface MediaRef {
  path: string;
  image: boolean;
}

export function extractMediaRefs(md: string): MediaRef[] {
  const refs: MediaRef[] = [];
  const seen = new Set<string>();
  const re = /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) {
    const target = m[2];
    if (!target || /^(https?:|data:|tg:|#)/i.test(target)) continue;
    if (!MEDIA_EXT.test(target)) continue;
    const clean = target.replace(/^file:\/\//i, "");
    if (seen.has(clean)) continue;
    seen.add(clean);
    refs.push({ path: clean, image: IMAGE_EXT.test(clean) });
  }
  return refs;
}

function inline(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);

    if (rest.startsWith("`")) {
      const end = rest.indexOf("`", 1);
      if (end > 1) {
        out += `<code>${escapeHtml(rest.slice(1, end))}</code>`;
        i += end + 1;
        continue;
      }
    }

    const img = /^!\[([^\]]*)\]\(([^)\s]+)\)/.exec(rest);
    if (img) {
      out += escapeHtml(img[1]);
      i += img[0].length;
      continue;
    }

    const link = /^\[([^\]]+)\]\(([^)\s]+(?:\s+"[^"]*")?)\)/.exec(rest);
    if (link) {
      const url = link[2].replace(/\s+"[^"]*"$/, "");
      if (/^(https?:|tg:|mailto:)/i.test(url)) out += `<a href="${escapeAttr(url)}">${inline(link[1])}</a>`;
      else out += inline(link[1]);
      i += link[0].length;
      continue;
    }

    let matched = false;
    for (const token of ["**", "__", "~~"]) {
      if (rest.startsWith(token)) {
        const end = rest.indexOf(token, token.length);
        if (end > token.length) {
          const body = inline(rest.slice(token.length, end));
          if (token === "~~") out += `<s>${body}</s>`;
          else out += `<b>${body}</b>`;
          i += end + token.length;
          matched = true;
          break;
        }
      }
    }
    if (matched) continue;

    if (rest.startsWith("*") || rest.startsWith("_")) {
      const token = rest[0];
      const end = rest.indexOf(token, 1);
      if (end > 1) {
        out += `<i>${inline(rest.slice(1, end))}</i>`;
        i += end + 1;
        continue;
      }
    }

    out += escapeHtml(src[i]);
    i++;
  }
  return out;
}

export function toTelegramBlocks(md: string): string[] {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === "") {
      i++;
      continue;
    }

    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const body = escapeHtml(code.join("\n"));
      blocks.push(lang ? `<pre><code class="language-${escapeAttr(lang)}">${body}</code></pre>` : `<pre>${body}</pre>`);
      continue;
    }

    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const items: string[] = [];
      const ordered = /^\s*\d+\.\s+/.test(line);
      while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ""));
        i++;
      }
      blocks.push(items.map((item, idx) => `${ordered ? `${idx + 1}.` : "•"} ${inline(item)}`).join("\n"));
      continue;
    }

    if (line.startsWith(">")) {
      const quote: string[] = [];
      while (i < lines.length && lines[i].startsWith(">")) {
        quote.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(`<blockquote>${inline(quote.join("\n"))}</blockquote>`);
      continue;
    }

    if (/^#{1,6}\s+/.test(line)) {
      blocks.push(`<b>${inline(line.replace(/^#{1,6}\s+/, ""))}</b>`);
      i++;
      continue;
    }

    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push("──────────");
      i++;
      continue;
    }

    const paragraph: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() !== "" && !/^(```|>|#{1,6}\s|\s*([-*+]|\d+\.)\s)/.test(lines[i])) {
      paragraph.push(lines[i]);
      i++;
    }
    blocks.push(inline(paragraph.join("\n")));
  }
  return blocks;
}

export function chunkHtml(blocks: string[], max = 3800): string[] {
  const out: string[] = [];
  let cur = "";
  for (const block of blocks) {
    if (block.length > max) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      const pre = /^<pre>(?:<code[^>]*>)?([\s\S]*?)(?:<\/code>)?<\/pre>$/.exec(block);
      if (pre) {
        const size = max - 12;
        const body = pre[1];
        for (let i = 0; i < body.length; i += size) out.push(`<pre>${body.slice(i, i + size)}</pre>`);
      } else {
        for (let i = 0; i < block.length; i += max) out.push(block.slice(i, i + max));
      }
      continue;
    }
    if (cur && cur.length + 2 + block.length > max) {
      out.push(cur);
      cur = block;
    } else {
      cur += (cur ? "\n\n" : "") + block;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function toTelegramHtml(md: string): string {
  return chunkHtml(toTelegramBlocks(md)).join("\n\n");
}

export function chunk(text: string, max = 3800): string[] {
  return chunkHtml(toTelegramBlocks(text), max);
}
