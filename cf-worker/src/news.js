function decodeXml(value = '') {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/<[^>]*>/g, '').trim();
}

function readXmlTag(xml, names) {
  for (const name of names) {
    const match = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, 'i'));
    if (match) return decodeXml(match[1]);
  }
  return '';
}

function isImportantCryptoNews(item) {
  const title = item.title || '';
  if (/hack|exploit|breach|黑客|攻击|被盗|安全漏洞|暂停提现|停止提现|破产|资不抵债|脱锚|脱钩|挤兑|清算危机/i.test(title)) return true;
  if (/(?:SEC|CFTC|美联储|央行|财政部|白宫|国会).{0,18}(?:批准|否决|宣布|决定|降息|加息|禁令|制裁|调查|起诉|法案|新规)|(?:批准|否决|宣布|决定|降息|加息|禁令|制裁|调查|起诉|法案|新规).{0,18}(?:SEC|CFTC|美联储|央行|财政部|白宫|国会)/i.test(title)) return true;
  if (/ETF/i.test(title) && /(?:批准|否决|获批|驳回|首批|上市|通过)/i.test(title)) return true;
  if (/(?:NSA|CISA|后量子|量子密码|密码学|cryptograph)/i.test(title) && /(?:威胁|风险|漏洞|攻击|联合声明|迁移|突破)/i.test(title)) return true;

  const marketWide = /BTC|比特币|ETH|以太坊|加密市场|全网/i.test(title);
  const sharpMove = /暴跌|暴涨|重挫|闪崩|急跌|急涨|大幅下跌|大幅上涨|创.{0,5}(?:新高|新低)|跌破|突破/i.test(title);
  const hasFivePercentMove = [...title.matchAll(/(\d+(?:\.\d+)?)\s*%/g)].some(([, value]) => Number(value) >= 5);
  return marketWide && sharpMove && hasFivePercentMove;
}

function titleTokens(title) {
  return new Set((title.match(/[0-9]+(?:\.[0-9]+)?%?|[a-zA-Z]{2,}/g) || []).map(token => token.toLowerCase()));
}

export async function getCryptoNews() {
  const feeds = [
    { source: 'Odaily', url: 'https://rss.odaily.news/rss/newsflash' },
    { source: 'PANews', url: 'https://rss.panewslab.com/zh/tvsq/rss' },
  ];
  const results = await Promise.allSettled(feeds.map(async ({ source, url }) => {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(5000),
      headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
    });
    if (!response.ok) throw new Error(`${source} HTTP ${response.status}`);
    const xml = await response.text();
    return [...xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map(([, , item]) => {
      const title = readXmlTag(item, ['title']);
      const linkTag = item.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
      const linkAttr = item.match(/<link\b[^>]*href=["']([^"']+)["']/i);
      const date = readXmlTag(item, ['pubDate', 'published', 'updated', 'dc:date']);
      const publishedMs = date ? Date.parse(date) : NaN;
      return {
        title,
        url: decodeXml(linkTag?.[1] || linkAttr?.[1] || ''),
        publishedAt: Number.isFinite(publishedMs) ? new Date(publishedMs).toISOString() : null,
        source,
      };
    }).filter(item => item.title && item.url);
  }));

  const items = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
  const byUrl = [...new Map(items.filter(isImportantCryptoNews).map(item => [item.url, item])).values()];
  byUrl.sort((a, b) => Date.parse(a.publishedAt || 0) - Date.parse(b.publishedAt || 0));

  const unique = [];
  for (const item of byUrl) {
    const itemTime = Date.parse(item.publishedAt || 0);
    const itemWords = titleTokens(item.title);
    const duplicate = unique.some(kept => {
      if (Math.abs(Date.parse(kept.publishedAt || 0) - itemTime) > 5 * 60 * 1000) return false;
      const keptWords = titleTokens(kept.title);
      if (!itemWords.size || !keptWords.size) return false;
      const overlap = [...itemWords].filter(word => keptWords.has(word)).length;
      return overlap / Math.min(itemWords.size, keptWords.size) >= 0.6;
    });
    if (!duplicate) unique.push(item);
  }

  unique.sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
  const allFeedsFailed = results.every(result => result.status === 'rejected');
  return {
    items: unique.slice(0, 30),
    updatedAt: new Date().toISOString(),
    sources: feeds.map(feed => feed.source),
    partial: results.some(result => result.status === 'rejected'),
    ...(allFeedsFailed ? { error: '快讯源暂时不可用' } : {}),
  };
}
