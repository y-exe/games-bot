import {
  type ActionRowBuilder,
  type ButtonBuilder,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from 'discord.js';
import { legalFooter } from './cards.js';
import { ThumbnailSize } from './components.js';
import { emoji } from './emojis.js';
import { noMentions } from './mentions.js';

export function profileCard(
  title: string,
  summary: string,
  body: string,
  avatar: string,
  rows: ActionRowBuilder<ButtonBuilder>[] = [],
  accent = 0x3498db,
  extras: unknown[] = [],
) {
  const container = new ContainerBuilder()
    .setAccentColor(accent)
    .addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(`## ${emoji('status_info')} ${title}\n${summary}`),
        )
        .setThumbnailAccessory(new ThumbnailBuilder({ media: { url: avatar }, size: ThumbnailSize.Small } as never)),
    );
  if (body) container.addTextDisplayComponents(new TextDisplayBuilder().setContent(body));
  if (rows.length) {
    container.addSeparatorComponents(new SeparatorBuilder().setSpacing(SeparatorSpacingSize.Small));
    for (const row of rows) container.addActionRowComponents(row);
  }
  for (const extra of extras) container.components.push(extra as never);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(legalFooter));
  return { flags: MessageFlags.IsComponentsV2 as const, components: [container], allowedMentions: noMentions };
}
