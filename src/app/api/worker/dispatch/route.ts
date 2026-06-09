import { NextResponse } from 'next/server';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export async function POST(request: Request) {
  // Validate QStash Signature here in production to ensure request authenticity
  
  const { articleId, tags } = await request.json();

  if (!articleId || !tags || tags.length === 0) {
    return NextResponse.json({ skipped: true });
  }

  const article = await prisma.article.findUnique({ where: { id: articleId } });
  if (!article) return new NextResponse('Article not found', { status: 404 });

  // Find all distinct users matching any of the tags in a single fast indexed query
  const subscriptions = await prisma.subscription.findMany({
    where: {
      tag: { in: tags },
    },
    include: {
      user: true,
    },
  });

  const uniqueUsers = Array.from(new Map(subscriptions.map(sub => [sub.user.id, sub.user])).values());

  // Batch user notifications concurrently 
  const deliveryResults = await Promise.allSettled(
    uniqueUsers.map(async (user) => {
      return sendWebhookNotification(user.platformId, article);
    })
  );

  return NextResponse.json({ success: true, notificationsSent: deliveryResults.length });
}

async function sendWebhookNotification(platformId: string, article: { title: string; link: string }) {
  // Example configuration targeting a messaging platform (e.g., Telegram Bot API)
  const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
  if (!TELEGRAM_BOT_TOKEN) return;

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: platformId,
      text: `🔔 *New Match Found!*\n\n[${article.title}](${article.link})`,
      parse_mode: 'Markdown',
    }),
  });

  if (!response.ok) {
    throw new Error(`Failed to dispatch message to user platform ID: ${platformId}`);
  }
}
