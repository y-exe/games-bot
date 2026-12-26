import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  type StringSelectMenuBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from 'discord.js';
import type { ThumbnailSize } from './components.js';
import { emoji } from './emojis.js';
import { noMentions } from './mentions.js';

export type Status = 'success' | 'danger' | 'info' | 'warning' | 'pending';
const colors: Record<Status, number> = {
  success: 0x2ecc71,
  danger: 0xe74c3c,
  info: 0x3498db,
  warning: 0xe67e22,
  pending: 0x95a5a6,
};
export const legalFooter =
  '-# [利用規約](https://github.com/y-exe/games-bot/blob/main/TERMS_OF_SERVICE.md)・[プライバシーポリシー](https://github.com/y-exe/games-bot/blob/main/PRIVACY_POLICY.md)';
export type CardRow = ActionRowBuilder<ButtonBuilder> | ActionRowBuilder<StringSelectMenuBuilder>;
export function button(id: string, label: string, style = ButtonStyle.Secondary, icon?: string, disabled = false) {
  const b = new ButtonBuilder()
    .setCustomId(id)
    .setLabel(label)
    .setStyle(icon && /^<a?:status_[^:]+:\d+>$/.test(icon) ? ButtonStyle.Secondary : style)
    .setDisabled(disabled);
  if (icon && !/^:[^:]+:$/.test(icon)) b.setEmoji(icon);
  return b;
}
export const row = (...buttons: ButtonBuilder[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
export function card(
  title: string,
  body: string,
  status: Status = 'info',
  rows: CardRow[] = [],
  footer?: string,
  image?: string,
  thumbnail?: string,
  accent?: number,
  options: { repeatEmojis?: boolean; bodyRows?: CardRow[]; thumbnailSize?: ThumbnailSize; extras?: unknown[] } = {},
) {
  const container = new ContainerBuilder().setAccentColor(accent ?? colors[status]);
  const heading = `## ${emoji(`status_${status}`)} ${title}`;
  if (thumbnail) {
    container.addSectionComponents(
      new SectionBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(heading)).setThumbnailAccessory(
        new ThumbnailBuilder({
          ...(options.thumbnailSize !== undefined ? { size: options.thumbnailSize } : {}),
        } as never).setURL(thumbnail),
      ),
    );
    if (body) container.addTextDisplayComponents(new TextDisplayBuilder().setContent(body));
  } else
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`${heading}${body ? `\n${body}` : ''}`));
  for (const extra of options.extras ?? []) container.components.push(extra as never);
  if (image)
    container.addMediaGalleryComponents(
      new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(image).setDescription(title)),
    );
  if (footer) container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${footer}`));
  const seen = new Set<string>();
  const addRow = (r: CardRow) => {
    const data = r.toJSON();
    for (const control of data.components)
      if (control.type === 2 && 'emoji' in control && control.emoji) {
        const key = control.emoji.id ?? control.emoji.name!;
        if (seen.has(key) && !options.repeatEmojis) delete control.emoji;
        else seen.add(key);
      }
    // 生JSONを直接入れる (discord.js未対応の新コンポーネント型を壊さないため)。toJSONはthisを返し、複製後も正しく直列化できるようにする。
    container.components.push(
      Object.assign(data, {
        toJSON() {
          return this;
        },
      }) as never,
    );
  };
  for (const r of options.bodyRows ?? []) addRow(r);
  if (rows.length) {
    // 直前が折りたたみ (type 24) の場合は自前の区切り線があるので追加しない
    const last = container.components.at(-1) as { type?: number } | undefined;
    if (last?.type !== 24)
      container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
    for (const r of rows) addRow(r);
  }
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(legalFooter));
  return { flags: MessageFlags.IsComponentsV2 as const, components: [container], allowedMentions: noMentions };
}
export function errorCard(message: string) {
  return card('操作を確認してください', message.replace(/。(?!\n|$)/g, '。\n'), 'warning');
}
type RawComponent = Record<string, unknown> & {
  type: number;
  components?: unknown[];
  items?: unknown[];
  custom_id?: string;
  disabled?: boolean;
};
export function disableRawButtons(
  components: readonly unknown[],
  match?: (customId: string) => boolean,
): RawComponent[] {
  // 出力は関数を持たない生JSONにする (structuredCloneやREST送信で安全に扱えるように)。
  const plain = (value: unknown): RawComponent => {
    const clone = { ...(value as RawComponent) };
    delete clone.toJSON;
    return clone;
  };
  return components.map((component) => {
    const value = component as { toJSON?: () => unknown };
    const data = plain(typeof value.toJSON === 'function' ? value.toJSON() : component);
    if (Array.isArray(data.components) || Array.isArray(data.items)) {
      if (Array.isArray(data.components)) data.components = disableRawButtons(data.components, match);
      if (Array.isArray(data.items)) data.items = disableRawButtons(data.items, match);
      return data;
    }
    if (
      [2, 3, 5, 6, 7, 8].includes(data.type) &&
      typeof data.custom_id === 'string' &&
      (!match || match(data.custom_id))
    )
      return { ...data, disabled: true };
    return data;
  });
}
