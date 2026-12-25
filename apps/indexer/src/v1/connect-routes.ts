/**
 * The routes of connect requests as the mount, the OpenAPI document and the
 * page read them. How they work is in `connect/`.
 */

import { z } from "zod";

import type { ConnectApi, CountRequest } from "../connect/api.js";
import * as s from "./schemas.js";

interface ConnectInput {
  readonly params: never;
  readonly body: never;
  /** The request's read key came with the call. */
  readonly asker: boolean;
  /** Counts a request that is left here against whoever may be held to it, and refuses it past their allowance. */
  readonly count: CountRequest;
}

export interface ConnectRoute {
  readonly id: string;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly summary: string;
  readonly notes?: string;
  readonly params: z.ZodObject;
  readonly body?: z.ZodObject;
  readonly status: 200 | 201;
  /**
   * What the bearer token of the request's own maker is to the route. Such
   * calls count against the request and not against the address they come from.
   */
  readonly readKey: "none" | "optional" | "required";
  readonly answer: z.ZodObject;
  handle(api: ConnectApi, input: ConnectInput): Promise<unknown>;
}

const answer = (id: string, data: z.ZodType) => z.strictObject({ data }).meta({ id: `${id}Answer` });
const person = answer("ConnectPerson", s.ConnectPerson);
const view = answer("GetConnectRequest", s.ConnectRequestView);

type OfRequest = { readonly params: { readonly code: string }; readonly asker: boolean };
type OfPerson = { readonly params: { readonly code: string; readonly did: string } };

export const CONNECT_ROUTES: readonly ConnectRoute[] = [
  {
    id: "createConnectRequest",
    method: "POST",
    path: "/connect/requests",
    summary: "Leave a signed request to connect, and get the code a person opens it with.",
    notes: "A website's request is signed by its service's operator; on Mainnet the service must be one that Tab's curation has reviewed. An agent's is signed by its own key, and on Mainnet it names its services, each of them reviewed. A request is good for 15 minutes.",
    params: z.strictObject({}),
    body: s.NewConnectRequest,
    status: 201,
    readKey: "none",
    answer: answer("CreateConnectRequest", s.ConnectCreated),
    handle: (api, { body, count }) => api.create(body, count),
  },
  {
    id: "getConnectRequest",
    method: "GET",
    path: "/connect/requests/{code}",
    summary: "The request behind a code, as it was signed.",
    params: s.ConnectParams,
    status: 200,
    readKey: "optional",
    answer: view,
    handle: (api, input) => {
      const { params, asker } = input as OfRequest;
      return api.read(params.code, asker);
    },
  },
  {
    id: "askToApprove",
    method: "POST",
    path: "/connect/requests/{code}/people",
    summary: "Say which ME ID wants to approve a request, so the key's holder can consent to it.",
    params: s.ConnectParams,
    body: s.ConnectAsk,
    status: 200,
    readKey: "none",
    answer: person,
    handle: (api, input) => {
      const { params, body } = input as OfRequest & { readonly body: { readonly did: string } };
      return api.ask(params.code, body.did);
    },
  },
  {
    id: "getConnectPerson",
    method: "GET",
    path: "/connect/requests/{code}/people/{did}",
    summary: "The key's consent for one ME ID, once it is given.",
    params: s.ConnectPersonParams,
    status: 200,
    readKey: "none",
    answer: person,
    handle: (api, input) => {
      const { params } = input as OfPerson;
      return api.person(params.code, params.did);
    },
  },
  {
    id: "giveConsent",
    method: "POST",
    path: "/connect/requests/{code}/consents",
    summary: "Give the key's consent for one ME ID. Only for whoever made the request.",
    params: s.ConnectParams,
    body: s.ConnectConsent,
    status: 200,
    readKey: "required",
    answer: person,
    handle: (api, input) => {
      const { params, body } = input as OfRequest & { readonly body: { readonly did: string; readonly signature: string } };
      return api.consent(params.code, body.did, body.signature);
    },
  },
  {
    id: "declineConnectRequest",
    method: "POST",
    path: "/connect/requests/{code}/decline",
    summary: "Turn a request down, so whoever made it knows.",
    params: s.ConnectParams,
    status: 200,
    readKey: "none",
    answer: view,
    handle: (api, input) => api.decline((input as OfRequest).params.code),
  },
];
