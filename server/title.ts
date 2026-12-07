import { ActionType, type SessionState } from "@microsoft/agent-host-protocol";
import type {
  AhpClient,
  Subscription,
} from "@microsoft/agent-host-protocol/client";
import { clientIds } from "./transport.ts";

// AHP dispatch is a notification. Its matching action envelope carries acceptance or rejection.
async function setSessionTitle(
  client: AhpClient,
  resource: string,
  subscription: Subscription,
  title: string,
): Promise<void> {
  const { clientSeq } = client.dispatch(resource, {
    type: ActionType.SessionTitleChanged,
    title,
  });
  const readReply = async () => {
    for await (const event of subscription) {
      if (event.type !== "action") continue;
      const { origin, rejectionReason } = event.params;
      if (
        origin?.clientSeq !== clientSeq ||
        origin.clientId !== clientIds.get(client)
      )
        continue;
      if (rejectionReason) throw new Error(rejectionReason);
      return;
    }
    throw new Error("AHP disconnected before acknowledging the session title");
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      readReply(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error("AHP session title acknowledgement timed out")),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readSession(
  client: AhpClient,
  resource: string,
  title?: string,
  onTitleError?: (error: unknown) => void,
) {
  const { result, subscription } = await client.subscribe(resource);
  try {
    const state = result.snapshot?.state as SessionState | undefined;
    if (title && title !== state?.title) {
      try {
        await setSessionTitle(client, resource, subscription, title);
        return state && { ...state, title };
      } catch (error) {
        if (!onTitleError) throw error;
        onTitleError(error);
      }
    }
    return state;
  } finally {
    await subscription.close();
  }
}
