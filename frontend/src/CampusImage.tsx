import { useState } from 'react';

const stickers = import.meta.glob<string>('./assets/danxi-stickers/*.webp', {
  eager: true, query: '?url', import: 'default',
});

function campusImageUrl(src?: string) {
  try {
    const url = new URL(src || '');
    return url.protocol === 'https:' && url.hostname === 'image.fduhole.com' && !url.port
      && !url.username && !url.password && /^\/i\/.+\.(?:jpe?g|png|gif|webp|avif)$/i.test(url.pathname)
      ? url.href : undefined;
  } catch { return undefined; }
}

export function CampusImage({ src, alt }: { src?: string; alt?: string }) {
  const [failedSrc, setFailedSrc] = useState<string>();
  const stickerId = src?.replace(/^danxi_/, 'dx_');
  if (stickerId && /^dx_[a-z0-9_]+$/.test(stickerId)) {
    const sticker = stickers[`./assets/danxi-stickers/${stickerId}.webp`];
    if (!sticker || failedSrc === sticker) return <span className="source-image-note">[表情：{alt || stickerId}]</span>;
    return <img className="campus-sticker" src={sticker} alt={alt || `树洞表情 ${stickerId}`}
      width={50} height={50} onError={() => setFailedSrc(sticker)} />;
  }
  const url = campusImageUrl(src);
  if (!url) return <span className="source-image-note">{alt ? `[图片：${alt}]` : '[图片]'}（暂不支持此图片地址）</span>;
  if (failedSrc === url) return <span className="source-image-note" role="status">{alt || '树洞配图'}加载失败，图片可能已失效，请稍后重新展开来源。</span>;
  return <span className="source-image"><img src={url} alt={alt || '树洞帖子配图'} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailedSrc(url)} /></span>;
}
