/**
 * View components: the pieces a route assembles.
 *
 * These sit above `components/custom-ui` and below the routes. They know how a
 * page is laid out and nothing about where data came from, so every one of them
 * takes already-decoded props and none imports a client, a framework, or the
 * chain. That is what lets them be rendered in a plain Node test.
 */

export { EmptyChain, type EmptyChainProps } from "./empty-chain";
export { PageIntro, type PageIntroProps } from "./page-intro";
