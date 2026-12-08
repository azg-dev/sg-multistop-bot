// Minimal Telegram Bot API sender. Only what the bot needs: sendMessage.

export function createTelegram({ token, fetchFn = fetch }) {
  const base = `https://api.telegram.org/bot${token}`;
  return {
    async sendMessage(chatId, text) {
      const res = await fetchFn(`${base}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        console.error(`sendMessage failed (${res.status}): ${detail.slice(0, 200)}`);
      }
    },
  };
}
