import type { APIAllowedMentions, MessageMentionOptions } from 'discord.js';

export const noMentions: MessageMentionOptions = { parse: [], repliedUser: false };
export const noApiMentions: APIAllowedMentions = { parse: [], replied_user: false };
