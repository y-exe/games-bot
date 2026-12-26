import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PermissionFlagsBits } from 'discord.js';
import { requireSummaryHistory } from '../src/commands/utility.ts';

const view = BigInt(PermissionFlagsBits.ViewChannel),
  history = BigInt(PermissionFlagsBits.ReadMessageHistory);
const guild = (bits) => ({ members: { me: { permissionsIn: () => ({ has: (mask) => (bits & mask) === mask }) } } });

test('要約はチャンネル閲覧とメッセージ履歴閲覧の両方の権限を要求する', () => {
  assert.doesNotThrow(() => requireSummaryHistory(guild(view | history), '1'));
  assert.throws(() => requireSummaryHistory(guild(history), '1'), /チャンネルを見る/);
  assert.throws(() => requireSummaryHistory(guild(view), '1'), /メッセージ履歴を読む/);
  assert.throws(() => requireSummaryHistory(null, '1'), /権限/);
});
