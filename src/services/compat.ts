// discord.jsが未対応の新コンポーネントに対する互換処理 (discord.js 14.x用)。
// Menu Action Item (type 26) はButtonInteractionとして処理できるよう、
// 受信時にcomponent_typeをButton (2) に書き換える。customId・応答方法はボタンと同一。
type InteractionPayload = { data?: { component_type?: number } };
export function enableMenuActionItems(client: unknown) {
  const action = (client as { actions: { InteractionCreate: { handle: (data: InteractionPayload) => unknown } } })
    .actions.InteractionCreate;
  const original = action.handle.bind(action);
  action.handle = (data: InteractionPayload) => {
    if (data?.data?.component_type === 26) data.data.component_type = 2;
    return original(data);
  };
}
