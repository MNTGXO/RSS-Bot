import { NextResponse } from 'next/server';
import { PrismaClient } from '@prisma/client';
import Parser from 'rss-parser';

const prisma = new PrismaClient();
const parser = new Parser();

export const maxDuration = 60; // Max duration for Vercel Pro Hobby/Pro bounds

export async function GET(request: Request) {
  // Simple cron auth check
  const authHeader = request.headers.get('authorization');
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return new NextResponse('Unauthorized', { status: 401 });
  }

  const feeds = await prisma.feed.findMany();
  
  // Process feeds concurrently in batches to prevent hitting serverless limits
  const results = await Promise.allSettled(
    feeds.map(async (feed) => {
      const headers: Record<string, string> = {};
      if (feed.etag) headers['If-None-Match'] = feed.etag;
      if (feed.lastModified) headers['If-Modified-Since'] = feed.lastModified;

      const response = await fetch(feed.url, { headers, cache: 'no-store' });

      // 304 Not Modified means zero execution time wasted parsing
      if (response.status === 304) return { feedUrl: feed.url, status: 'unchanged' };
      if (!response.ok) throw new Error(`HTTP Error ${response.status}`);

      const xmlText = await response.text();
      const feedData = await parser.parseString(xmlText);
      
      const newEtag = response.headers.get('etag');
      const newLastModified = response.headers.get('last-modified');

      let newArticlesCount = 0;

      for (const item of feedData.items) {
        if (!item.guid || !item.title || !item.link) continue;

        // Clean up and extract tags
        const tags = Array.from(
          new Set(
            [...(item.categories || []), ...(item.keywords || [])]
              .map((t) => t.trim().toLowerCase())
              .filter(Boolean)
          )
        );

        // Upsert article to prevent processing duplicates
        const article = await prisma.article.upsert({
          where: { guid: item.guid },
          update: {},
          create: {
            guid: item.guid,
            title: item.title,
            link: item.link,
            tags: tags,
          },
        });

        // If it's a freshly created article, fan out notifications
        if (article.createdAt >= new Date(Date.now() - 60000)) {
          newArticlesCount++;
          await queueNotificationDispatch(article.id, tags);
        }
      }

      // Update feed tracking headers
      await prisma.feed.update({
        where: { id: feed.id },
        data: { etag: newEtag, lastModified: newLastModified },
      });

      return { feedUrl: feed.url, status: 'processed', newArticles: newArticlesCount };
    })
  );

  return NextResponse.json({ success: true, summary: results });
}

// Push to an external background worker queue (Upstash QStash) to prevent timeout
async function queueNotificationDispatch(articleId: string, tags: string[]) {
  if (tags.length === 0) return;

  await fetch(`https://qstash.upstash.io/v1/publish/${process.env.VERCEL_URL}/api/worker/dispatch`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${process.env.QSTASH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ articleId, tags }),
  });
}
