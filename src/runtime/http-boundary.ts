import type { CanonicalJson } from "../core/index.js";
import { requestTargetUtf16CodeUnitLimit } from "./http-limits.js";

// A runtime endpoint is the loopback address one HTTP owner binds and every
// client of that owner connects to. Only the composition supplies it.
export class RuntimeEndpoint {
  readonly #admitted = true;
  readonly host = "127.0.0.1";
  readonly port: number;
  readonly origin: string;
  readonly hostHeader: string;

  private constructor(port: number) {
    this.port = port;
    this.hostHeader = `${this.host}:${port}`;
    this.origin = `http://${this.hostHeader}`;
    Object.freeze(this);
  }

  static loopback(port: number): RuntimeEndpoint {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError("A runtime endpoint port must be an integer from 1 to 65535.");
    return new RuntimeEndpoint(port);
  }

  static isAdmitted(value: unknown): value is RuntimeEndpoint {
    return typeof value === "object" && value !== null && #admitted in value;
  }
}

export const productionRuntimeEndpoint = RuntimeEndpoint.loopback(46630);

export const jsonContentType = "application/json";
export const problemJsonContentType = "application/problem+json";
export const noStoreCacheControl = "no-store";
export const runtimeIdentityPath = "/api/v1/runtime-identity";
export const publicApiPathPrefix = "/api/v1/";
export const internalApiPathPrefix = "/api/v1/internal/";
export const localControlApiPathPrefix = "/api/v1/internal/control/";
export const routeMethods = Object.freeze(["GET", "POST", "DELETE"] as const);
export type RouteMethod = typeof routeMethods[number];

export type RuntimeHttpRequest =
  | Readonly<{
      method: "POST";
      path: string;
      body: CanonicalJson;
    }>
  | Readonly<{
      method: "GET" | "DELETE";
      path: string;
      body?: never;
    }>;

export const routeMutationClasses = Object.freeze(["none", "declared_control"] as const);
export type RouteMutation = typeof routeMutationClasses[number];

export const routeSuccessStatuses = Object.freeze([200, 201] as const);
export type RouteSuccessStatus = typeof routeSuccessStatuses[number];

export interface RequestTarget {
  readonly pathname: string;
  readonly query: string;
}

export const parseRequestTarget = (value: string | undefined): RequestTarget | undefined => {
  if (
    value === undefined ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("#") ||
    value.includes("\r") ||
    value.includes("\n") ||
    value.length > requestTargetUtf16CodeUnitLimit
  ) return undefined;
  const queryIndex = value.indexOf("?");
  const pathname = queryIndex === -1 ? value : value.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : value.slice(queryIndex);
  if (pathname.length === 0) return undefined;
  return Object.freeze({ pathname, query });
};
