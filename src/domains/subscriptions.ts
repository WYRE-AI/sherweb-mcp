/**
 * Subscriptions domain tools for Sherweb MCP Server
 *
 * Handles subscription listing, detail lookup, and quantity amendments.
 * Uses the Service Provider API (v1 Beta): https://api.sherweb.com/service-provider/v1
 *
 * Sherweb keys subscriptions off a `customerId` query parameter rather than a
 * nested customer path, and exposes no single-subscription endpoint — detail
 * lookup reads the customer's collection and selects the match.
 *
 * Quantity changes are asynchronous: POSTing an amendment returns an
 * amendment ID plus a tracking ID, and the caller polls
 * sherweb_subscriptions_amendment_status for the outcome.
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  type DomainHandler,
  type CallToolResult,
  type ItemCollection,
  errorResult,
  findByKey,
  jsonResult,
  requireString,
} from "../utils/types.js";
import { serviceProviderRequest } from "../utils/client.js";
import { elicitConfirmation, isElicitationAvailable } from "../utils/elicitation.js";
import {
  CONFIRM_TOKEN_TTL_MS,
  consumeConfirmToken,
  issueConfirmToken,
} from "../utils/confirm-token.js";
import { logger } from "../utils/logger.js";
import { findCustomer } from "./customers.js";
import {
  buildSubscriptionCard,
  SUBSCRIPTION_CARD_META,
} from "../card.builder.js";

/** Sherweb request tracking IDs are GUIDs; allow only ID-shaped values. */
const TRACKING_ID_PATTERN = /^[A-Za-z0-9-]+$/;

/** Documented response of a successful amendment submission. */
interface AmendmentReceipt {
  subscriptionsAmendmentId?: string;
  trackingId?: { requestTrackingId?: string };
}

/**
 * Subscription domain tool definitions
 */
function getTools(): Tool[] {
  return [
    {
      name: "sherweb_subscriptions_list",
      description:
        "List a customer's subscriptions with product name, SKU, quantity, billing cycle, purchase date, fees and commitment term.",
      inputSchema: {
        type: "object",
        properties: {
          customerId: {
            type: "string",
            description: "The customer's unique ID (UUID)",
          },
        },
        required: ["customerId"],
      },
    },
    {
      name: "sherweb_subscriptions_get",
      description:
        "Get one subscription's full details. Sherweb exposes subscriptions only per customer, so this reads that customer's subscription details and selects the match.",
      _meta: SUBSCRIPTION_CARD_META,
      inputSchema: {
        type: "object",
        properties: {
          customerId: {
            type: "string",
            description: "The customer's unique ID (UUID)",
          },
          subscriptionId: {
            type: "string",
            description: "The subscription's unique ID (UUID)",
          },
        },
        required: ["customerId", "subscriptionId"],
      },
    },
    {
      name: "sherweb_subscriptions_change_quantity",
      description:
        "Change a subscription's quantity (seats/licenses). This affects billing. Clients that support MCP elicitation prompt the user for approval; without elicitation the change is cancelled unless the server operator enabled the confirm_token flow, in which case the first call returns a preview and confirm_token without submitting a change. After the user approves, call again with the same customerId, subscriptionId, quantity and confirm_token (valid for 5 minutes and single-use). A submission returns a tracking ID to poll with sherweb_subscriptions_amendment_status.",
      inputSchema: {
        type: "object",
        properties: {
          customerId: {
            type: "string",
            description: "The customer's unique ID (UUID)",
          },
          subscriptionId: {
            type: "string",
            description: "The subscription to amend (UUID)",
          },
          quantity: {
            type: "number",
            description: "The new quantity (number of seats/licenses)",
          },
          confirm_token: {
            type: "string",
            description: "Single-use token from the preview when MCP elicitation is unavailable and the server enables the confirm_token flow (SHERWEB_QUANTITY_CONFIRM_TOKEN=enabled)",
          },
        },
        required: ["customerId", "subscriptionId", "quantity"],
      },
    },
    {
      name: "sherweb_subscriptions_amendment_status",
      description:
        "Check the status of a submitted subscription amendment using the tracking ID returned by sherweb_subscriptions_change_quantity. Returns Unknown, Queued, Processing, Success or Failure.",
      inputSchema: {
        type: "object",
        properties: {
          trackingId: {
            type: "string",
            description:
              "The requestTrackingId returned when the amendment was submitted",
          },
        },
        required: ["trackingId"],
      },
    },
  ];
}

/**
 * The two-step confirm_token fallback for clients without MCP elicitation is
 * off unless the operator sets SHERWEB_QUANTITY_CONFIRM_TOKEN to exactly
 * "enabled". Read on every call so the flag cannot be cached stale.
 */
export function isQuantityConfirmTokenEnabled(): boolean {
  return process.env.SHERWEB_QUANTITY_CONFIRM_TOKEN === "enabled";
}

/** Seat increase above which the preview warns, regardless of the ratio. */
export const LARGE_SEAT_INCREASE = 50;

/**
 * Informational warnings for the confirm_token preview. They never block the
 * change; they make a risky amendment stand out before the user approves it.
 * - newQuantity 0 (removes every seat)
 * - more than double the current quantity
 * - an increase of more than LARGE_SEAT_INCREASE seats
 * - a cut to less than half the current quantity
 */
export function quantityChangeWarnings(
  currentQuantity: number | null,
  newQuantity: number
): string[] {
  const warnings: string[] = [];
  if (newQuantity === 0) {
    warnings.push("New quantity is 0: this removes every seat on the subscription.");
  }
  if (currentQuantity === null) return warnings;
  if (currentQuantity > 0 && newQuantity > currentQuantity * 2) {
    warnings.push(`New quantity ${newQuantity} is more than double the current ${currentQuantity}.`);
  }
  if (newQuantity - currentQuantity > LARGE_SEAT_INCREASE) {
    warnings.push(`New quantity adds more than ${LARGE_SEAT_INCREASE} seats (${currentQuantity} to ${newQuantity}).`);
  }
  if (newQuantity > 0 && newQuantity < currentQuantity / 2) {
    warnings.push(`New quantity ${newQuantity} is less than half the current ${currentQuantity}.`);
  }
  return warnings;
}

/**
 * Handle subscription domain tool calls
 */
async function handleCall(
  toolName: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  switch (toolName) {
    case "sherweb_subscriptions_list": {
      const { customerId } = args as { customerId: string };

      logger.info("API call: subscriptions.list", { customerId });

      return jsonResult(
        await serviceProviderRequest("/billing/subscriptions", {
          params: { customerId },
        })
      );
    }

    case "sherweb_subscriptions_get": {
      const { customerId, subscriptionId } = args as {
        customerId: string;
        subscriptionId: string;
      };

      logger.info("API call: subscriptions.get", { customerId, subscriptionId });

      // The subscription-details payload carries no customer name, so the
      // MCP Apps card needs a second, independent request. Start it now so it
      // overlaps the details fetch instead of running after it. The catch
      // keeps the not-found path below from surfacing an unhandled rejection.
      const customerPromise = findCustomer(customerId).catch(() => undefined);

      const response = await serviceProviderRequest<ItemCollection>(
        "/billing/subscriptions/details",
        { params: { customerId } }
      );
      const subscription = findByKey(response.items, "id", subscriptionId);

      if (!subscription) {
        return errorResult(
          `Subscription '${subscriptionId}' was not found for customer '${customerId}'. Use sherweb_subscriptions_list to see that customer's subscriptions.`
        );
      }

      // MCP Apps: attach the normalized card payload the ui:// subscription
      // card renders from. Best-effort — any failure just means no card, the
      // model-visible JSON is otherwise unchanged.
      let payload: unknown = subscription;
      try {
        const card = await buildSubscriptionCard(
          subscription,
          customerId,
          () => customerPromise
        );
        if (card) {
          payload = { ...subscription, _card: card };
        }
      } catch {
        // Card building never affects the tool result.
      }

      return jsonResult(payload);
    }

    case "sherweb_subscriptions_change_quantity": {
      const { customerId, subscriptionId, quantity } = args as {
        customerId: string;
        subscriptionId: string;
        quantity: number;
      };

      // The confirm_token fallback is operator opt-in (SHERWEB_QUANTITY_CONFIRM_TOKEN=enabled).
      // With it off, or when the client supports elicitation, this is the
      // #89 fail-closed prompt: anything but an explicit yes cancels.
      if (isElicitationAvailable() || !isQuantityConfirmTokenEnabled()) {
        const confirmed = await elicitConfirmation(
          `Are you sure you want to change the quantity of subscription ${subscriptionId} for customer ${customerId} to ${quantity}? This will affect billing.`
        );

        if (confirmed !== true) {
          return jsonResult({
            cancelled: true,
            reason:
              confirmed === false
                ? "Cancelled by user."
                : "Not confirmed: the confirmation prompt was declined, dismissed, or is not supported by this MCP client. No change was made.",
          });
        }
      } else {
        if (
          typeof customerId !== "string" || !customerId.trim() ||
          typeof subscriptionId !== "string" || !subscriptionId.trim() ||
          !Number.isInteger(quantity) || quantity < 0
        ) {
          return errorResult("Expected non-empty customerId and subscriptionId strings and a non-negative integer quantity.");
        }

        const fields = { customerId, subscriptionId, quantity };
        const suppliedToken = args.confirm_token;
        // Absent, null or an empty string means "no token yet": show the preview.
        if (suppliedToken === undefined || suppliedToken === null || suppliedToken === "") {
          const response = await serviceProviderRequest<ItemCollection>(
            "/billing/subscriptions/details",
            { params: { customerId } }
          );
          const subscription = findByKey(response.items, "id", subscriptionId);
          if (!subscription) {
            return errorResult(
              `Subscription '${subscriptionId}' was not found for customer '${customerId}'. Use sherweb_subscriptions_list to see that customer's subscriptions.`
            );
          }

          const customer = await findCustomer(customerId).catch(() => undefined);
          const customerName = [
            customer?.displayName, customer?.organizationName,
            customer?.companyName, customer?.name,
          ].find((name) => typeof name === "string" && name.trim());
          const currentQuantity = typeof subscription.quantity === "number"
            ? subscription.quantity
            : null;
          const warnings = quantityChangeWarnings(currentQuantity, quantity);
          const { token, expiresAt } = issueConfirmToken(fields);
          return jsonResult({
            confirmationRequired: true,
            preview: {
              customerId,
              customerName,
              subscriptionId,
              productName: typeof subscription.productName === "string"
                ? subscription.productName
                : undefined,
              currentQuantity,
              newQuantity: quantity,
            },
            ...(warnings.length > 0 ? { warnings } : {}),
            confirm_token: token,
            expiresAt: new Date(expiresAt).toISOString(),
            expiresInSeconds: CONFIRM_TOKEN_TTL_MS / 1000,
            note: "No change has been made. Show this preview to the user and get their explicit approval, then call sherweb_subscriptions_change_quantity again with the same customerId, subscriptionId, quantity and this confirm_token. The token is single-use and expires in 5 minutes.",
          });
        }

        const confirmation = consumeConfirmToken(suppliedToken, fields);
        if (!confirmation.ok) {
          const reasons = {
            malformed: "The confirm_token is malformed.",
            invalid: "The confirm_token does not match this customer, subscription and quantity or was not issued by this server.",
            expired: "The confirm_token has expired. Request a new preview.",
            used: "The confirm_token was already used. Request a new preview.",
          };
          return jsonResult({ cancelled: true, reason: reasons[confirmation.reason] });
        }
      }

      logger.info("API call: subscriptions.createAmendment", {
        customerId,
        subscriptionId,
        quantity,
      });

      const response = await serviceProviderRequest<AmendmentReceipt>(
        "/billing/subscriptions/amendments",
        {
          method: "POST",
          params: { customerId },
          body: {
            subscriptionAmendmentParameters: [
              { subscriptionId, newQuantity: quantity },
            ],
          },
        }
      );

      const trackingId = response.trackingId?.requestTrackingId;

      return jsonResult({
        subscriptionsAmendmentId: response.subscriptionsAmendmentId,
        trackingId,
        note:
          "The amendment was accepted but is processed asynchronously — it is not applied yet." +
          (trackingId
            ? ` Poll sherweb_subscriptions_amendment_status with trackingId '${trackingId}' to confirm the outcome.`
            : " Sherweb returned no tracking ID, so the outcome cannot be polled."),
      });
    }

    case "sherweb_subscriptions_amendment_status": {
      const trackingId = requireString(args, "trackingId", toolName);

      // Sherweb tracking IDs are GUIDs. Reject anything else before building
      // the URL: encodeURIComponent leaves "." and ".." intact, and URL
      // resolution would collapse them onto a parent path.
      if (!TRACKING_ID_PATTERN.test(trackingId)) {
        return errorResult(
          `${toolName}: invalid trackingId '${trackingId}'. Expected the ID returned by sherweb_subscriptions_change_quantity (letters, digits and hyphens only).`
        );
      }

      logger.info("API call: subscriptions.trackRequest", { trackingId });

      // /tracking/{id} is Sherweb's generic request tracker, not a
      // subscription-specific endpoint — it lives under this domain because
      // amendments are currently the only async operation the server submits.
      return jsonResult(
        await serviceProviderRequest(
          `/tracking/${encodeURIComponent(trackingId)}`
        )
      );
    }

    default:
      return errorResult(`Unknown subscriptions tool: ${toolName}`);
  }
}

export const subscriptionsHandler: DomainHandler = { getTools, handleCall };
