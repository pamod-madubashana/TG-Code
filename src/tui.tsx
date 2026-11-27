/** @jsxImportSource @opentui/solid */
const tui = async (api: any): Promise<void> => {
  try {
    api.ui.toast.show({ message: "Telegram connected", variant: "success", duration: 3000 });
  } catch {
    // ignore
  }
  api.slots.register({
    order: 150,
    slots: {
      sidebar_content() {
        return (
          <box>
            <text>
              <b>Plugins</b>
            </text>
            <text fg="#4ade80">• Telegram connected</text>
          </box>
        );
      },
    },
  });
};

export default { id: "tg-code.cli", tui };
