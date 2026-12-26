import {
  type Attachment,
  type AttachmentBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  ComponentType,
  type FileUploadModalData,
  type GuildMember,
  type Message,
  type MessageCreateOptions,
  MessageFlags,
  type ModalSubmitInteraction,
  PermissionFlagsBits,
  type User,
} from 'discord.js';
import { redact, UserError } from '../errors.js';
import { postErrorLog } from '../services/error-log.js';
import { trackExpiringButtons, trackInteractionButtons } from '../ui/button-expiry.js';
import { card } from '../ui/cards.js';
import { noMentions } from '../ui/mentions.js';
import { resolveGuildTarget } from './targets.js';

export class Context {
  private response?: Message;
  private privateDelivery = false;
  makePrivate() {
    if (!this.privateDelivery) this.response = undefined;
    this.privateDelivery = true;
  }
  constructor(
    readonly source: Message | ChatInputCommandInteraction | ModalSubmitInteraction | ButtonInteraction,
    readonly client: Client,
    readonly args: string[] = [],
  ) {}
  get slash() {
    return 'options' in this.source ? this.source : undefined;
  }
  get modal() {
    return 'fields' in this.source ? (this.source as ModalSubmitInteraction) : undefined;
  }
  get componentSource() {
    return 'customId' in this.source && !('fields' in this.source) ? (this.source as ButtonInteraction) : undefined;
  }
  get user() {
    return (
      this.slash?.user ??
      this.modal?.user ??
      ('user' in this.source ? this.source.user : (this.source as Message).author)
    );
  }
  get channel() {
    return this.source.channel;
  }
  get channelId() {
    return this.source.channelId ?? '';
  }
  get guild() {
    return this.source.guild;
  }
  get member() {
    return this.source.member as GuildMember | null;
  }
  get id() {
    return this.source.id;
  }
  get canManage() {
    return this.member?.permissions?.has(PermissionFlagsBits.ManageMessages) ?? false;
  }
  get admin() {
    return this.member?.permissions?.has(PermissionFlagsBits.Administrator) ?? false;
  }
  text(option: string, index = 0, fallback = '') {
    return this.slash?.options.getString(option) ?? this.args[index] ?? fallback;
  }
  async target(option: string, index = 0): Promise<User | undefined> {
    const user = this.slash?.options.getUser(option);
    const input = user?.id ?? this.args[index];
    if (input === undefined) return undefined;
    if (!this.guild) throw new UserError('相手の指定はサーバー内で行ってください。');
    return resolveGuildTarget(this.guild, input);
  }
  attachment(preferred = 'image'): Attachment | undefined {
    const slashAttachment = this.slash?.options.getAttachment(preferred) ?? this.slash?.options.getAttachment('image');
    if (slashAttachment) return slashAttachment;
    for (const data of this.modal?.fields.fields.values() ?? [])
      if (data.type === ComponentType.FileUpload) return (data as FileUploadModalData).attachments.first();
    return 'attachments' in this.source ? this.source.attachments.first() : undefined;
  }
  async prepare(privateReply = false) {
    if (this.slash) this.privateDelivery = this.privateDelivery || privateReply;
    if (this.slash && !this.slash.deferred && !this.slash.replied)
      await this.slash.deferReply({ flags: this.privateDelivery ? MessageFlags.Ephemeral : undefined });
    else if (this.modal) {
      this.privateDelivery = this.privateDelivery || privateReply;
      if (!this.modal.deferred && !this.modal.replied)
        await this.modal.deferReply({ flags: this.privateDelivery ? MessageFlags.Ephemeral : undefined });
    } else if (this.componentSource) {
      this.privateDelivery = this.privateDelivery || privateReply;
      if (!this.componentSource.deferred && !this.componentSource.replied)
        await this.componentSource.deferReply({ flags: this.privateDelivery ? MessageFlags.Ephemeral : undefined });
    } else if (!this.slash && !this.privateDelivery && this.channel && 'sendTyping' in this.channel)
      await this.channel.sendTyping();
  }
  private deliver(message: Message) {
    const interaction = this.slash ?? this.modal ?? this.componentSource;
    if (interaction) trackInteractionButtons(interaction, message);
    else trackExpiringButtons(message);
    return message;
  }
  async send(payload: MessageCreateOptions): Promise<Message> {
    payload = { ...payload, allowedMentions: noMentions };
    if (this.slash) {
      if (this.slash.deferred || this.slash.replied)
        return this.deliver(
          await this.slash.editReply({ ...payload, flags: MessageFlags.IsComponentsV2 } as Parameters<
            ChatInputCommandInteraction['editReply']
          >[0]),
        );
      await this.slash.reply({
        ...payload,
        flags: MessageFlags.IsComponentsV2 | (this.privateDelivery ? MessageFlags.Ephemeral : 0),
      } as Parameters<ChatInputCommandInteraction['reply']>[0]);
      return this.deliver(await this.slash.fetchReply());
    }
    if (this.modal) {
      if (this.modal.deferred || this.modal.replied)
        return this.deliver(await this.modal.editReply({ ...payload, flags: MessageFlags.IsComponentsV2 }));
      await this.modal.reply({
        ...payload,
        flags: MessageFlags.IsComponentsV2 | (this.privateDelivery ? MessageFlags.Ephemeral : 0),
      });
      return this.deliver(await this.modal.fetchReply());
    }
    const component = this.componentSource;
    if (component) {
      if (component.deferred || component.replied)
        return this.deliver(await component.editReply({ ...payload, flags: MessageFlags.IsComponentsV2 }));
      await component.reply({
        ...payload,
        flags: MessageFlags.IsComponentsV2 | (this.privateDelivery ? MessageFlags.Ephemeral : 0),
      });
      return this.deliver(await component.fetchReply());
    }
    if (this.response)
      return this.deliver(await this.response.edit({ ...payload, attachments: [] } as Parameters<Message['edit']>[0]));
    this.response = this.privateDelivery
      ? await this.user.send(payload)
      : await (this.source as Message).reply(payload);
    return this.deliver(this.response);
  }
  async sendAttachments(files: AttachmentBuilder[]): Promise<Message> {
    const payload = { files, allowedMentions: noMentions };
    const interaction = this.slash ?? this.modal ?? this.componentSource;
    if (interaction)
      return interaction.followUp({ ...payload, flags: this.privateDelivery ? MessageFlags.Ephemeral : undefined });
    return this.privateDelivery ? this.user.send(payload) : (this.source as Message).reply(payload);
  }
  async error(message: string) {
    return this.send(card('操作を確認してください', redact(message).replace(/。(?!\n|$)/g, '。\n'), 'warning'));
  }
  async fail(payload: MessageCreateOptions, privateReply = false, diagnostic: MessageCreateOptions = payload) {
    if (privateReply) postErrorLog(diagnostic as Record<string, unknown>);
    return this.send(payload);
  }
}
export { positiveAmount } from '../data/money.js';
