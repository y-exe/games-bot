import { ActionRowBuilder, MessageFlags } from 'discord.js';

// discord.js未対応の新コンポーネント (2026-12) を生JSONで扱うヘルパー。
// https://docs.discord.com/developers/components/reference
type Raw = Record<string, unknown> & { toJSON(): unknown };

function payload(type: number, data: Record<string, unknown>): Raw {
  const value = { type, ...data };
  // toJSONはthisを返す (スプレッドで複製しても複製側が直列化されるように)。
  return Object.assign(value, {
    toJSON() {
      return this;
    },
  });
}

/** 折りたたみ (type 24) の1項目。componentsはdiscord.jsのビルダーも渡せる。 */
export interface CollapsibleItem {
  label: string;
  description?: string;
  expanded?: boolean;
  components: unknown[];
}

/**
 * 折りたたみ表示 (Collapsible)。開閉はクライアント側だけでinteractionは発生しない。
 * コンテナまたはメッセージ直下に置ける。ネストは不可。
 */
export function collapsible(...items: (CollapsibleItem | CollapsibleItem[])[]): Raw {
  return payload(24, {
    items: items.flat().map((item) => ({
      label: item.label,
      ...(item.description ? { description: item.description } : {}),
      ...(item.expanded ? { expanded: true } : {}),
      components: item.components.map((child) =>
        typeof child === 'string'
          ? { type: 10, content: child }
          : ((child as { toJSON?: () => unknown }).toJSON?.() ?? child),
      ),
    })),
  });
}

/** オーバーフローメニュー (type 25) の項目。customIdとurlはどちらか一方。 */
export function menuAction(
  label: string,
  action: Partial<{ customId: string; url: string; danger: boolean }> = {},
): Raw {
  return payload(26, {
    label,
    ...(action.url ? { url: action.url, style: 3 } : { style: action.danger ? 2 : 1 }),
    ...(action.customId ? { custom_id: action.customId } : {}),
  });
}

/** オーバーフローメニュー (type 25)。1グループあたり1〜8項目・全体で最大8項目。 */
export function overflowMenu(...groups: (Raw[] | { label?: string; items: Raw[] })[]): Raw {
  return payload(25, {
    groups: groups.map((group) => {
      const { label, items } = Array.isArray(group) ? { items: group } : group;
      return { ...(label ? { label } : {}), components: items };
    }),
  });
}

/** サムネイルの表示サイズ (Thumbnail.size)。 */
export enum ThumbnailSize {
  LargeResponsive = 0,
  Large = 1,
  MediumResponsive = 2,
  Medium = 3,
  Small = 4,
}

/** Label (type 18) + Color Picker (type 28) を含むモーダル用コンポーネント。 */
export function colorPickerLabel(
  label: string,
  customId: string,
  options: { description?: string; default?: number; required?: boolean } = {},
): Raw {
  return payload(18, {
    label,
    ...(options.description ? { description: options.description } : {}),
    component: payload(28, {
      custom_id: customId,
      ...(options.required === false ? { required: false } : {}),
      ...(options.default !== undefined ? { default: options.default } : {}),
    }),
  });
}

/** モーダルのcomponentsをdiscord.jsに渡す際の生データ。 */
export function rawModal(customId: string, title: string, components: unknown[]) {
  return {
    custom_id: customId,
    title,
    components: components.map((child) => (child as { toJSON?: () => unknown }).toJSON?.() ?? child),
    toJSON() {
      return this;
    },
  };
}

export const isComponentsV2 = MessageFlags.IsComponentsV2;

/** オーバーフローメニューを1つ置いたActionRow (cardのbodyRows用)。 */
export function overflowRow(...groups: Parameters<typeof overflowMenu>) {
  return new ActionRowBuilder().addComponents(overflowMenu(...groups) as never);
}
