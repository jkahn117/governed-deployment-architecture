import type { BuildAttempt, BuildProgressEvent, BuildSession } from "@gda/contracts";
import { Agent, type Connection } from "agents";

const defaultRetentionMs = 15 * 60 * 1000;

type BuildSessionAgentState = {
  buildAttempt: BuildAttempt | undefined;
  buildSession: BuildSession | undefined;
  buildEvents: BuildProgressEvent[];
};

const initialBuildSessionState: BuildSessionAgentState = {
  buildAttempt: undefined,
  buildSession: undefined,
  buildEvents: [],
};

/**
 * Agent-backed build-session manager for transient state and progress events.
 *
 * Canonical build truth still lives in control-plane records. This object gives
 * the prototype an Agents SDK coordination resource for live status without
 * making build logs durable audit history. Agent state is used so browser and
 * model clients can subscribe through the Agents SDK route while existing Worker
 * RPC call sites can keep using the same build-session methods.
 */
export class BuildSessionObject extends Agent<Env, BuildSessionAgentState> {
  override initialState = initialBuildSessionState;

  override shouldConnectionBeReadonly(): boolean {
    return true;
  }

  override validateStateChange(
    _nextState: BuildSessionAgentState,
    source: Connection | "server",
  ): void {
    if (source !== "server") {
      throw new Error("build-session state is server-owned");
    }
  }

  async setBuildAttempt(buildAttempt: BuildAttempt): Promise<void> {
    this.setState({ ...this.state, buildAttempt });
  }

  async setSession(buildSession: BuildSession): Promise<void> {
    this.setState({ ...this.state, buildSession });
    await this.schedule(new Date(buildSession.expiresAt), "expireSession");
  }

  async appendEvents(buildEvents: BuildProgressEvent[]): Promise<void> {
    if (buildEvents.length === 0) {
      return;
    }

    const eventsById = new Map<string, BuildProgressEvent>();

    for (const existingEvent of this.state.buildEvents) {
      eventsById.set(existingEvent.id, existingEvent);
    }

    for (const buildEvent of buildEvents) {
      eventsById.set(buildEvent.id, buildEvent);
    }

    this.setState({
      ...this.state,
      buildEvents: [...eventsById.values()].sort((left, right) => left.sequence - right.sequence),
    });
  }

  getSnapshot(): Promise<{
    buildAttempt: BuildAttempt | undefined;
    buildSession: BuildSession | undefined;
    buildEvents: BuildProgressEvent[];
  }> {
    return Promise.resolve(this.state);
  }

  async closeSession(): Promise<void> {
    const buildSession = this.state.buildSession;

    if (buildSession === undefined) {
      await this.schedule(defaultRetentionMs / 1000, "expireSession");
      return;
    }

    this.setState({
      ...this.state,
      buildSession: {
        ...buildSession,
        status: "closed",
      },
    });
    await this.schedule(defaultRetentionMs / 1000, "expireSession");
  }

  async expireSession(): Promise<void> {
    // Retention is intentionally short-lived: durable audit history lives in the repository.
    this.setState(initialBuildSessionState);
  }
}
