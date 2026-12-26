import {
  ActivityType,
  Client,
  Events,
  GatewayIntentBits,
  type Interaction,
  type InteractionEditReplyOptions,
  type Message,
  MessageFlags,
  Routes,
} from 'discord.js';
import { handleAutocomplete } from './commands/autocomplete.js';
import { Context, positiveAmount } from './commands/context.js';
import { commandNames } from './commands/definitions.js';
import { authorizeChannel } from './commands/delivery.js';
import { Economy } from './commands/economy.js';
import { Editor } from './commands/editor.js';
import { handleHelp } from './commands/help.js';
import { parseLegacy } from './commands/legacy.js';
import { media } from './commands/media.js';
import { CommandCooldowns, channelAllowsComponent, expiringPrefixes } from './commands/policy.js';
import { handlePromptSubmit, needsPrompt, openPrompt, promptCard } from './commands/prompts.js';
import { TextStudio } from './commands/text-studio.js';
import {
  handleRateSwitch,
  handleSummary,
  handleSummaryAsk,
  handleTenkiSwitch,
  handleTimeHelp,
  handleTimeSwitch,
  utility,
} from './commands/utility.js';
import { requireToken, settings } from './config.js';
import { Store } from './data/store.js';
import { TextTemplates } from './data/text-templates.js';
import { errorReport, redact, UserError } from './errors.js';
import { type GameKind, Games } from './games/manager.js';
import { syncStartupCommands } from './services/command-sync.js';
import { enableMenuActionItems } from './services/compat.js';
import { MediaWorker } from './services/media.js';
import { Operations } from './services/operations.js';
import { rememberRankingUser } from './services/ranking-users.js';
import { taxScheduler } from './services/tax.js';
import {
  buttonExpiryMs,
  getButtonDeadline,
  getDisabledAt,
  startButtonExpirySweep,
  stopButtonExpirySweep,
} from './ui/button-expiry.js';
import { disableRawButtons } from './ui/cards.js';
import { syncBotEmojis } from './ui/emoji-sync.js';
import { loadEmojis } from './ui/emojis.js';
import { exceptionCards, replyWithError, setErrorChannels } from './ui/errors.js';
import { noApiMentions, noMentions } from './ui/mentions.js';

requireToken();
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  allowedMentions: noMentions,
});
enableMenuActionItems(client);
if (settings.production && !settings.databaseUrl) throw new UserError('本番起動にはDATABASE_URLが必要です。');
const store = new Store();
try {
  await store.initialize();
} catch (error) {
  const report = errorReport(error, 'database startup');
  await store.close();
  throw new UserError(`データベースの初期化に失敗しました。エラーID: ${report.id}`);
}
loadEmojis();
const allowed = await store.allowedChannels();
setErrorChannels(allowed);
const games = new Games(client, store);
const economy = new Economy(store, () => client.user!.id);
const editor = new Editor(client);
const worker = new MediaWorker();
const textStudio = new TextStudio(new TextTemplates(store), worker);
const gameNames = new Set(['othello', 'connectfour', 'janken', 'highlow', 'chess', 'minesweeper']);
const economyNames = new Set(['point', 'login', 'give', 'bet', 'gamble', 'bankrupt']);
const mediaNames = new Set(['text1', 'text2', 'text3', 'text4', 'text5', 'watermark', 'gaming', '5000', 'voice']);
const cooldowns = new CommandCooldowns();
const rememberUser = (user: Parameters<typeof rememberRankingUser>[1]) =>
  void rememberRankingUser(store, user).catch(() => console.error('ランキングのユーザー名を保存できませんでした。'));
async function execute(name: string, ctx: Context) {
  if (!ctx.guild) return;
  if (!settings.production && ctx.guild.id !== settings.guildId) return;
  if (!(await authorizeChannel(name, ctx, allowed))) return;
  cooldowns.take(ctx.user.id, name);
  rememberUser(ctx.user);
  if (!ctx.slash && needsPrompt(name, ctx)) return ctx.send(promptCard(name));
  if (name === 'imakita' || (name === 'textc' && ctx.slash)) ctx.makePrivate();
  await ctx.prepare(name === 'embed' || name === 'leave' || name === 'imakita' || name === 'sync');
  if (gameNames.has(name)) {
    const target = name === 'minesweeper' ? undefined : await ctx.target('opponent', name === 'highlow' ? 1 : 0);
    if (target?.bot && target.id !== client.user!.id) throw new UserError('他のBotを対戦相手に指定できません。');
    if (name === 'highlow' && target?.bot)
      throw new UserError('ハイローは人同士で対戦してください。Botは指名できません。');
    return games.create(
      name as GameKind,
      ctx.user.id,
      ctx.channelId,
      (p) => ctx.send(p),
      target?.id,
      ctx.slash?.options.getInteger('size') ?? 8,
      name === 'highlow' ? positiveAmount(ctx.text('amount')) : 0n,
      name === 'minesweeper' ? ctx.text('difficulty') : '',
    );
  }
  if (name === 'leave') {
    const message = await ctx.send(await games.leave(ctx.user.id));
    games.trackLeave(message.id, (p) => ctx.send(p));
    return message;
  }
  if (economyNames.has(name)) return economy.run(name, ctx);
  if (name === 'text' || name === 'textc') return textStudio.open(ctx, name === 'textc');
  if (mediaNames.has(name)) return media(name, ctx, worker);
  if (name === 'embed') return editor.open(ctx);
  return utility(name, ctx, store, allowed);
}
async function interaction(i: Interaction) {
  if (i.isAutocomplete()) {
    if (!i.inCachedGuild() || (!settings.production && i.guildId !== settings.guildId))
      return void i.respond([]).catch(() => {});
    try {
      await handleAutocomplete(i, (channelId) => editor.recentEditorCards(channelId));
    } catch {
      await i.respond([]).catch(() => {});
    }
    return;
  }
  if (!i.inCachedGuild() || (!settings.production && i.guildId !== settings.guildId)) return;
  try {
    if (!i.isChatInputCommand()) rememberUser(i.user);
    if (i.isChatInputCommand()) await execute(i.commandName, new Context(i, client));
    else if (i.isButton() || i.isStringSelectMenu()) {
      if (!channelAllowsComponent(i.customId, i.channelId, allowed))
        throw new UserError(
          'このチャンネルではBot利用が**停止されています。**\n管理者が `setchannel` で再開できます。',
        );
      const deadline =
        getButtonDeadline(i.message.id) ??
        (i.message.editedTimestamp ?? i.message.createdTimestamp) +
          buttonExpiryMs(i.message.flags.has(MessageFlags.Ephemeral));
      if (expiringPrefixes.some((prefix) => i.customId.startsWith(prefix)) && Date.now() >= deadline) {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const selective = (id: string) => expiringPrefixes.some((prefix) => id.startsWith(prefix));
        const components = disableRawButtons(i.message.components, selective);
        if (i.message.flags.has(MessageFlags.Ephemeral))
          await i.webhook
            .editMessage(i.message.id, {
              components: components as InteractionEditReplyOptions['components'],
              flags: MessageFlags.IsComponentsV2,
              allowedMentions: noMentions,
            })
            .catch(() => {});
        else
          await i.client.rest
            .patch(Routes.channelMessage(i.channelId!, i.message.id), {
              body: { components, flags: MessageFlags.IsComponentsV2, allowed_mentions: noApiMentions },
            })
            .catch(() => {});
        const disabledAt = getDisabledAt(i.message.id) ?? deadline;
        throw new UserError(
          `このカードのボタンは <t:${Math.floor(disabledAt / 1000)}:R> に無効になりました。\n-# もう一度コマンドを実行してください。`,
        );
      }
      if (i.customId.startsWith('game:')) await games.handle(i);
      else if (i.customId.startsWith('txt:')) {
        if (!allowed.has(i.channelId)) throw new UserError('このチャンネルではBot利用が停止されています。');
        await textStudio.handle(i);
      } else if (i.isButton() && i.customId.startsWith('replay:')) await games.replay(i);
      else if (i.isButton() && i.customId.startsWith('eco:')) await economy.handle(i);
      else if (i.isButton() && i.customId.startsWith('help:')) await handleHelp(i);
      else if (i.isButton() && i.customId === 'time:help') await handleTimeHelp(i);
      else if (i.isButton() && i.customId.startsWith('time:')) await handleTimeSwitch(i);
      else if (i.isButton() && i.customId.startsWith('tenki:')) await handleTenkiSwitch(i);
      else if (i.isButton() && i.customId.startsWith('rate:')) await handleRateSwitch(i);
      else if (i.isButton() && i.customId.startsWith('summary:')) await handleSummary(i);
      else if (i.isButton() && i.customId.startsWith('editor:')) await editor.handle(i);
      else if (i.isButton() && i.customId.startsWith('again:')) {
        await economy.repeat(i, (kind) => cooldowns.take(i.user.id, kind));
      } else if (i.isButton() && i.customId.startsWith('prompt:')) await openPrompt(i);
      else throw new UserError('この操作は期限切れです。コマンドを開き直してください。');
    } else if (i.isModalSubmit() && i.customId.startsWith('prompt:'))
      await handlePromptSubmit(i, { client, allowed, execute });
    else if (i.isModalSubmit() && i.customId.startsWith('summary:')) await handleSummaryAsk(i);
    else if (i.isModalSubmit() && i.customId.startsWith('txt:')) {
      if (!allowed.has(i.channelId ?? '')) throw new UserError('このチャンネルではBot利用が停止されています。');
      await textStudio.handle(i);
    } else if (i.isModalSubmit() && i.customId.startsWith('editor:')) {
      if (!allowed.has(i.channelId ?? '')) throw new UserError('このチャンネルではBot利用が停止されています。');
      await editor.handle(i);
    }
  } catch (e) {
    try {
      await replyWithError(i, e);
    } catch {
      console.error('エラー通知を送信できませんでした。');
    }
  }
}
async function legacy(message: Message) {
  if (message.author.bot || !message.guild) return;
  if (!settings.production && message.guild.id !== settings.guildId) return;
  if (!allowed.has(message.channelId)) return;
  let ctx: Context | undefined;
  let operation = 'legacy command';
  try {
    const parsed = parseLegacy(message.content);
    if (!parsed) return;
    operation = parsed.name;
    ctx = new Context(message, client, parsed.args);
    await execute(parsed.name, ctx);
  } catch (e) {
    try {
      const failure = exceptionCards(e, operation);
      await ctx?.fail(failure.response, !(e instanceof UserError), failure.diagnostic);
    } catch {
      console.error('コマンドエラーの通知を送信できませんでした。');
    }
  }
}
let stopTax: (() => void) | undefined;
client.once(Events.ClientReady, async (ready) => {
  if (ready.user.id !== settings.applicationId) {
    console.error('トークンとアプリケーションIDが一致しません。');
    client.destroy();
    await store.close();
    process.exitCode = 1;
    return;
  }
  ready.user.setActivity('/help | games-bot by yexe', { type: ActivityType.Custom });
  await games.restore();
  stopTax = taxScheduler(store, () => ready.user.id);
  await startButtonExpirySweep(ready, allowed);
  console.log(
    `READY ${ready.user.tag} · ${settings.production ? 'production' : 'local'} · ${commandNames.size} commands · allowed channels ${allowed.size}`,
  );
});
const operations = new Operations();
client.on(Events.InteractionCreate, (i) => void operations.run(() => interaction(i)));
client.on(Events.MessageCreate, (m) => void operations.run(() => legacy(m)));
client.on(Events.Error, (e) => console.error(`Discord接続: ${redact(e.message)}`));
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  stopTax?.();
  await operations.drain();
  economy.close();
  await games.close();
  await worker.close();
  await stopButtonExpirySweep(client);
  client.destroy();
  await store.close();
}
const fatal = (error: unknown, operation: string) => {
  errorReport(error, operation);
  process.exitCode = 1;
  void stop().catch((e) => console.error(redact(e instanceof Error ? e.message : '終了処理失敗')));
};
process.on('unhandledRejection', (error) => fatal(error, 'unhandledRejection'));
process.on('uncaughtException', (error) => fatal(error, 'uncaughtException'));
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
try {
  client.rest.setToken(requireToken());
  await syncStartupCommands(client.rest, settings);
  await syncBotEmojis(client.rest, settings.applicationId, settings.dataDir);
  await client.login(requireToken());
} catch (e) {
  console.error(redact(e instanceof Error ? e.message : '起動に失敗しました。'));
  await stop();
  process.exitCode = 1;
}
