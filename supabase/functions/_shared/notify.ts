export interface Notifier {
  name: string
  send(message: string): Promise<void>
}

export function telegramNotifier(fetchFn: typeof fetch, botToken: string, chatId: string): Notifier {
  return {
    name: 'telegram',
    async send(message) {
      const res = await fetchFn(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: message.slice(0, 4096), disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`Telegram ${res.status}: ${(await res.text()).slice(0, 200)}`)
      await res.body?.cancel()
    },
  }
}

export function discordNotifier(fetchFn: typeof fetch, webhookUrl: string): Notifier {
  return {
    name: 'discord',
    async send(message) {
      const res = await fetchFn(webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: message.slice(0, 2000) }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(`Discord ${res.status}: ${(await res.text()).slice(0, 200)}`)
      await res.body?.cancel()
    },
  }
}

/** Channels with complete configuration; incomplete ones are skipped. */
export function notifiersFromEnv(env: (key: string) => string | undefined, fetchFn: typeof fetch): Notifier[] {
  const notifiers: Notifier[] = []
  const botToken = env('TELEGRAM_BOT_TOKEN')
  const chatId = env('TELEGRAM_CHAT_ID')
  if (botToken && chatId) notifiers.push(telegramNotifier(fetchFn, botToken, chatId))
  const discordUrl = env('DISCORD_WEBHOOK_URL')
  if (discordUrl) notifiers.push(discordNotifier(fetchFn, discordUrl))
  return notifiers
}
