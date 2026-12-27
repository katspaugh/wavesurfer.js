export type GeneralEventTypes = {
  // the name of the event and the data it dispatches with
  // e.g. 'entryCreated': [count: 1]
  [EventName: string]: unknown[]
}

type EventListener<EventTypes extends GeneralEventTypes, EventName extends keyof EventTypes> = (
  ...args: EventTypes[EventName]
) => void

type EventMap<EventTypes extends GeneralEventTypes> = {
  [EventName in keyof EventTypes]: Set<EventListener<EventTypes, EventName>>
}

/** A simple event emitter that can be used to listen to and emit events. */
class EventEmitter<EventTypes extends GeneralEventTypes> {
  private listeners = {} as EventMap<EventTypes>
  /** The original listener of each `once` wrapper, for un() to find the wrapper by */
  private onceListeners = new WeakMap<object, unknown>()

  /** Subscribe to an event. Returns an unsubscribe function. */
  public on<EventName extends keyof EventTypes>(
    event: EventName,
    listener: EventListener<EventTypes, EventName>,
    options?: { once?: boolean },
  ): () => void {
    if (!this.listeners[event]) {
      this.listeners[event] = new Set()
    }

    if (options?.once) {
      // Create a wrapper that removes itself after being called once
      const onceWrapper: EventListener<EventTypes, EventName> = (...args) => {
        this.un(event, onceWrapper)
        listener(...args)
      }
      this.onceListeners.set(onceWrapper, listener)
      this.listeners[event].add(onceWrapper)
      return () => this.un(event, onceWrapper)
    }

    this.listeners[event].add(listener)
    return () => this.un(event, listener)
  }

  /** Unsubscribe from an event */
  public un<EventName extends keyof EventTypes>(
    event: EventName,
    listener: EventListener<EventTypes, EventName>,
  ): void {
    this.listeners[event]?.forEach((added) => {
      if (added === listener || this.onceListeners.get(added) === listener) {
        this.listeners[event].delete(added)
      }
    })
  }

  /** Subscribe to an event only once */
  public once<EventName extends keyof EventTypes>(
    event: EventName,
    listener: EventListener<EventTypes, EventName>,
  ): () => void {
    return this.on(event, listener, { once: true })
  }

  /** Clear all events */
  public unAll(): void {
    // Clear the sets themselves, not just the map: an emit already in progress
    // holds a reference to its event's set and checks membership before each
    // call, so replacing the map alone would still call the remaining
    // listeners after unAll() (e.g. destroy() from inside a listener).
    for (const listeners of Object.values(this.listeners)) {
      ;(listeners as Set<unknown>).clear()
    }
    this.listeners = {} as EventMap<EventTypes>
  }

  /** Emit an event */
  protected emit<EventName extends keyof EventTypes>(eventName: EventName, ...args: EventTypes[EventName]): void {
    const listeners = this.listeners[eventName]
    if (listeners) {
      // Loop over a copy: Set.forEach also visits listeners added during the loop, so a once
      // listener that subscribes itself again would be called over and over in the same emit.
      // Listeners removed by an earlier listener are still skipped.
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) listener(...args)
      }
    }
  }
}

export default EventEmitter
