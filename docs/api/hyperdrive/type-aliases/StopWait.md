[**Hyperdrive API**](../../README.md)

***

[Hyperdrive API](../../README.md) / [hyperdrive](../README.md) / StopWait

# Type Alias: StopWait

> **StopWait** = `object`

For the calls that stop agents. Before an agent is stopped, its provider
may ask it to end what it is running, and Hyper waits for the answer with
no time limit of its own. Aborting `signal` ends that wait, for every
agent the call is stopping; an already aborted signal skips it. The call
is not cancelled: each agent is then stopped as usual, and the call
returns as it would have. Without a signal the wait lasts until the agent
answers or exits.

## Properties

### signal?

> `optional` **signal?**: `AbortSignal`
