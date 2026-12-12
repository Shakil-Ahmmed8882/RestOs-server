import axios from "axios";
import qs from "querystring";
import { randomUUID } from "crypto";
import mongoose from "mongoose";
import config from "../../config";
import PaymentModel from "./payment.model";
import OrdersModel from "../order/order.model";

const SSLCOMMERZ_BASE_URL = process.env.SSLCOMMERZ_BASE_URL?.trim().replace(/\/+$/, "");
const SSLCOMMERZ_API = SSLCOMMERZ_BASE_URL
  ? `${SSLCOMMERZ_BASE_URL}/gwprocess/v4/api.php`
  : process.env.IS_LIVE === "true"
    ? "https://securepay.sslcommerz.com/gwprocess/v4/api.php"
    : "https://sandbox.sslcommerz.com/gwprocess/v4/api.php";

const SSLCOMMERZ_VERIFY_API = SSLCOMMERZ_BASE_URL
  ? `${SSLCOMMERZ_BASE_URL}/validator/api/validationserverAPI.php`
  : process.env.IS_LIVE === "true"
    ? "https://securepay.sslcommerz.com/validator/api/validationserverAPI.php"
    : "https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php";
const bkashApi = (config.bkash_base_url || "https://tokenized.sandbox.bka.sh/v1.2.0-beta").replace(/\/+$/, "");
let bkashToken: string | undefined;
let bkashTokenExpiresAt = 0;
let bkashRefreshToken: string | undefined;
let bkashRefreshWindowStartedAt = 0;
let bkashRefreshCalls = 0;

async function getBkashToken() {
  const now = Date.now();
  if (bkashToken && now < bkashTokenExpiresAt - 5 * 60 * 1000) return bkashToken;
  if (now - bkashRefreshWindowStartedAt >= 60 * 60 * 1000) {
    bkashRefreshWindowStartedAt = now;
    bkashRefreshCalls = 0;
  }
  if (bkashToken && bkashRefreshToken && bkashRefreshCalls < 2) {
    bkashRefreshCalls += 1;
    const refreshed = await axios.post(`${bkashApi}/tokenized/checkout/token/refresh`, {
      app_key: config.bkash_app_key,
      app_secret: config.bkash_app_secret,
      refresh_token: bkashRefreshToken,
    }, { headers: { username: config.bkash_username, password: config.bkash_password }, timeout: 8000 });
    bkashToken = refreshed.data.id_token;
    bkashRefreshToken = refreshed.data.refresh_token || bkashRefreshToken;
    bkashTokenExpiresAt = now + 60 * 60 * 1000;
    return bkashToken;
  }
  const response = await axios.post(`${bkashApi}/tokenized/checkout/token/grant`, {
    app_key: config.bkash_app_key,
    app_secret: config.bkash_app_secret,
  }, { headers: { username: config.bkash_username, password: config.bkash_password }, timeout: 8000 });
  bkashToken = response.data.id_token;
  bkashRefreshToken = response.data.refresh_token;
  bkashTokenExpiresAt = now + 60 * 60 * 1000;
  if (!bkashToken) throw new Error("bKash did not grant an access token");
  return bkashToken;
}

class PaymentRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PaymentRequestError";
  }
}

async function syncPaidOrders(payment: any) {
  const orderIds = payment.orderIds?.length ? payment.orderIds : [payment.orderId];
  await OrdersModel.updateMany(
    { _id: { $in: orderIds } },
    { $set: { status: "confirmed", paymentStatus: "completed" } }
  );

  const cancelResult = await OrdersModel.updateMany(
    { user: payment.userId, status: "pending", _id: { $nin: orderIds } },
    { $set: { status: "canceled", paymentStatus: "cancelled" } }
  );
  return cancelResult.modifiedCount;
}

export const paymentService = {
  // Initiate payment with SSL Commerz (supports N orders in one transaction)
  async initiatePayment(
    input: { orderId?: string; orderIds?: string[]; provider?: "sslcommerz" | "bkash" },
    userId: string
  ) {
    let transactionId: string | undefined;
    try {
      const ids = input.orderIds?.length
        ? input.orderIds
        : input.orderId
          ? [input.orderId]
          : [];

      if (ids.length === 0) {
        throw new PaymentRequestError("Provide either orderId or orderIds[]");
      }

      const orders = await OrdersModel.find({ _id: { $in: ids } })
        .populate("user food");

      if (orders.length !== ids.length) {
        throw new PaymentRequestError("One or more orders not found");
      }

      if (orders.some((order) => order.status !== "pending" || order.paymentStatus === "completed")) {
        throw new PaymentRequestError("Only unpaid pending orders can be paid");
      }

      // All orders must belong to the same user (the caller).
      const sameUser = orders.every(
        (o) => String((o.user as any)?._id ?? o.user) === String(userId)
      );
      if (!sameUser) {
        throw new PaymentRequestError("Orders do not belong to the authenticated user");
      }

      const relatedOrderFilter = {
        $or: [
          { orderIds: { $in: ids } },
          { orderId: { $in: ids } },
        ],
      };
      const completedPayment = await PaymentModel.findOne({
        userId,
        status: "completed",
        ...relatedOrderFilter,
      });
      if (completedPayment) {
        await syncPaidOrders(completedPayment);
        throw new PaymentRequestError("These orders already have a completed payment. Refresh Purchases to see the updated status.");
      }

      const paymentAwaitingVerification = await PaymentModel.exists({
        userId,
        status: "pending",
        verificationPending: true,
        ...relatedOrderFilter,
      });
      if (paymentAwaitingVerification) {
        throw new PaymentRequestError("A previous payment is still being verified. Check Purchases before trying again.");
      }

      const storeId = process.env.STORE_ID;
      const storePasswd = process.env.STORE_PASSWD;
      if (!storeId || !storePasswd) {
        throw new Error(
          "SSLCommerz credentials missing — set STORE_ID and STORE_PASSWD in .env and fully restart the server"
        );
      }

      const totalAmount = Number(orders.reduce((sum, o) => sum + o.totalPrice, 0).toFixed(2));
      if (input.provider !== "bkash" && (totalAmount < 10 || totalAmount > 500000)) {
        throw new PaymentRequestError("SSLCommerz accepts BDT order totals from 10.00 to 500,000.00");
      }
      const primary = orders[0];
      // SSLCommerz accepts tran_id values up to 30 characters. A UUID-derived
      // identifier keeps retries unique without embedding the full order ID.
      const currentTransactionId = `TXN-${randomUUID().replace(/-/g, "").slice(0, 26)}`;
      transactionId = currentTransactionId;

      // SERVER_URL may or may not already include /api/v1. Normalize so we
      // never produce /api/v1/api/v1/... (the 404 bug in production).
      const rawServerUrl = (process.env.SERVER_URL || "http://localhost:5000").replace(/\/+$/, "");
      const apiBase = rawServerUrl.endsWith("/api/v1")
        ? rawServerUrl
        : `${rawServerUrl}/api/v1`;

      const productNames = orders
        .map((o) => (o.food as any)?.name || "Food Item")
        .slice(0, 5)
        .join(", ");

      const payment = new PaymentModel({
        orderId: primary._id,
        orderIds: orders.map((o) => o._id),
        userId,
        amount: totalAmount,
        currency: "BDT",
        transactionId,
        status: "pending",
        paymentMethod: input.provider ?? "sslcommerz",
      });
      await payment.save();

      if (input.provider === "bkash") {
        const token = await getBkashToken();
        const callbackURL = config.bkash_callback_url || `${apiBase}/payments/bkash/callback`;
        const bkashResponse = await axios.post(`${bkashApi}/tokenized/checkout/create`, {
          mode: "0011", payerReference: String(userId), callbackURL, amount: totalAmount.toFixed(2),
          currency: "BDT", intent: "sale", merchantInvoiceNumber: currentTransactionId,
        }, { headers: { Authorization: token, "X-APP-Key": config.bkash_app_key, "Content-Type": "application/json" }, timeout: 8000 });
        if (!bkashResponse.data.paymentID || !bkashResponse.data.bkashURL) throw new Error("bKash did not return a checkout URL");
        payment.bkashPaymentId = bkashResponse.data.paymentID;
        await payment.save();
        return { success: true, paymentUrl: bkashResponse.data.bkashURL, transactionId: currentTransactionId, orderIds: orders.map(o=>o._id), totalAmount };
      }

      const payload: Record<string, string | number> = {
        store_id: storeId,
        store_passwd: storePasswd,
        total_amount: totalAmount,
        currency: "BDT",
        tran_id: currentTransactionId,
        success_url: `${apiBase}/payments/success`,
        fail_url: `${apiBase}/payments/fail`,
        cancel_url: `${apiBase}/payments/cancel`,
        ipn_url: `${apiBase}/payments/ipn`,
        cus_name: (primary.user as any).name || "Customer",
        cus_email: (primary.user as any).email || "customer@example.com",
        cus_phone: (primary.user as any).phone || "01700000000",
        cus_add1: (primary.user as any).address || "Dhaka",
        cus_city: (primary.user as any).city || "Dhaka",
        cus_country: (primary.user as any).country || "Bangladesh",
        shipping_method: "NO",
        num_of_item: orders.length,
        product_name: productNames || "Food Order",
        product_category: "food",
        product_profile: "general",
      };

      const response = await axios.post(SSLCOMMERZ_API, qs.stringify(payload), {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        timeout: 15000,
      });

      if (response.data.status !== "SUCCESS") {
        throw new Error(response.data.failedreason || "Payment initiation failed");
      }

      return {
        success: true,
        paymentUrl: response.data.GatewayPageURL,
        transactionId: currentTransactionId,
        sessionkey: response.data.sessionkey,
        orderIds: orders.map((o) => o._id),
        totalAmount,
      };
    } catch (error: any) {
      if (error instanceof PaymentRequestError) {
        throw error;
      }
      const axiosCode = axios.isAxiosError(error) ? error.code : undefined;
      const providerStatus = axios.isAxiosError(error) ? error.response?.status : undefined;
      const timedOut =
        axiosCode === "ECONNABORTED" ||
        axiosCode === "ETIMEDOUT" ||
        /timeout/i.test(String(error?.message ?? ""));
      const providerUnavailable = timedOut || axiosCode === "ECONNREFUSED" || (providerStatus ?? 0) >= 500;
      const providerName = input.provider === "bkash" ? "bKash" : "SSLCommerz";
      const safeError = timedOut
        ? `${providerName} did not respond before the checkout request timed out`
        : `${providerName} could not start the checkout session`;

      if (transactionId) {
        await PaymentModel.updateOne(
          { transactionId },
          {
            $set: {
              status: "failed",
              sslcommerzResponse: {
                error: safeError,
                at: new Date().toISOString(),
              },
            },
          }
        ).catch(() => undefined);
      }

      // Keep provider diagnostics useful without logging request payloads,
      // store credentials, or raw network error messages.
      console.error("[payment] SSLCommerz initiation failed", {
        reason: timedOut ? "timeout" : "provider_error",
        code: axiosCode,
      });

      if (providerUnavailable) {
        throw new Error(
          `Payment provider unavailable: ${providerName} is temporarily unavailable. Try the other payment method or retry. Your order is still pending.`
        );
      }
      throw new Error(`Payment initiation error: ${safeError}`);
    }
  },

  async handleBkashCallback(paymentId: string | undefined, status: string | undefined) {
    if (!paymentId) return false;
    const payment = await PaymentModel.findOne({ bkashPaymentId: paymentId, paymentMethod: "bkash" });
    if (!payment) return false;
    if (payment.status === "completed") return payment.transactionId;
    if (status?.toLowerCase() !== "success") {
      await PaymentModel.updateOne({ _id: payment._id, status: "pending" }, { $set: { status: status?.toLowerCase() === "cancel" ? "cancelled" : "failed" } });
      return false;
    }
    const token = await getBkashToken();
    const result = await axios.post(`${bkashApi}/tokenized/checkout/execute`, { paymentID: paymentId }, { headers: { Authorization: token, "X-APP-Key": config.bkash_app_key, "Content-Type": "application/json" }, timeout: 8000 });
    if (String(result.data.statusCode) !== "0000") {
      await PaymentModel.updateOne({ _id: payment._id, status: "pending" }, { $set: { status: "failed", sslcommerzResponse: result.data } });
      return false;
    }
    const settled = await PaymentModel.findOneAndUpdate({ _id: payment._id, status: "pending" }, { $set: { status: "completed", verificationPending: false, sslcommerzResponse: result.data } }, { new: true });
    if (settled) await syncPaidOrders(settled);
    if (settled) return settled.transactionId;
    const alreadySettled = await PaymentModel.findOne({ _id: payment._id, status: "completed" }).select("transactionId");
    return alreadySettled?.transactionId ?? false;
  },

  // Verify payment from SSL Commerz IPN
  async verifyPayment(
    transactionId: string,
    validationId: string
  ) {
    try {
      const existingPayment = await PaymentModel.findOne({ transactionId });
      if (!existingPayment) throw new Error("Payment record not found");
      if (existingPayment.status === "completed") {
        await syncPaidOrders(existingPayment);
        return { success: true, message: "Payment already verified", payment: existingPayment };
      }
      const storeId = process.env.STORE_ID;
      const storePasswd = process.env.STORE_PASSWD;
      if (!storeId || !storePasswd) throw new Error("SSLCommerz credentials are not configured");

      // SSLCommerz validator API uses GET with query string, not POST JSON.
      const response = await axios.get(SSLCOMMERZ_VERIFY_API, {
        params: {
          val_id: validationId,
          store_id: storeId,
          store_passwd: storePasswd,
          format: "json",
        },
        timeout: 15000,
      });

      console.log("[verifyPayment] response status:", response.data?.status);

      const isValid =
        response.data?.status === "VALID" ||
        response.data?.status === "VALIDATED";
      const verifiedTranId = String(response.data?.tran_id ?? "");
      const verifiedAmount = Number(response.data?.currency_amount ?? response.data?.amount);
      const verifiedCurrency = String(
        response.data?.currency ?? response.data?.currency_type ?? ""
      ).toUpperCase();
      if (!isValid) throw new Error("SSLCommerz did not validate this payment");
      if (verifiedTranId !== transactionId) throw new Error("SSLCommerz transaction ID does not match");
      if (!Number.isFinite(verifiedAmount) || Math.abs(verifiedAmount - existingPayment.amount) > 0.01) {
        throw new Error("SSLCommerz amount does not match the order total");
      }
      if (verifiedCurrency !== String(existingPayment.currency).toUpperCase()) {
        throw new Error("SSLCommerz currency does not match the payment");
      }
      if (String(response.data?.risk_level ?? "") !== "0") {
        throw new Error("SSLCommerz marked this transaction as high risk");
      }
      if (response.data?.store_id && String(response.data.store_id) !== storeId) {
        throw new Error("SSLCommerz store ID does not match");
      }

      // The verifier response must match the transaction record before any order is confirmed.

      // Update payment record
      const payment = await PaymentModel.findOneAndUpdate(
        { transactionId, status: { $ne: "completed" } },
        { $set: { status: "completed", verificationPending: false, sslcommerzResponse: response.data } },
        { new: true }
      );

      const confirmedPayment = payment ?? await PaymentModel.findOne({ transactionId });
      if (!confirmedPayment || confirmedPayment.status !== "completed") {
        throw new Error("Payment state changed during verification");
      }

      // Confirm every order tied to this payment (works for single and multi-order)
      // Cancel every OTHER pending order for this user. The user is done with
      // checkout — any leftover pending rows are stale (duplicates from the
      // user re-adding the same item to cart). Keep them in the DB as
      // "canceled" so order history stays auditable.
      const cancelledCount = await syncPaidOrders(confirmedPayment);
      console.log(
        "[verifyPayment] cancelled stale pending orders for user:",
        cancelledCount
      );

      return {
        success: true,
        message: "Payment verified successfully",
        payment: confirmedPayment,
      };
    } catch (error: any) {
      throw new Error(`Payment verification error: ${error.message}`);
    }
  },

  // Demo / hobby-project mock payment — skips SSLCommerz entirely.
  // Creates a Payment doc, marks it completed, confirms all orders. One call.
  async markVerificationPending(transactionId: string) {
    await PaymentModel.updateOne(
      { transactionId, status: { $ne: "completed" } },
      {
        $set: {
          status: "pending",
          verificationPending: true,
        },
      }
    );
  },

  async mockPay(
    input: { orderId?: string; orderIds?: string[] },
    userId: string
  ) {
    const ids = input.orderIds?.length
      ? input.orderIds
      : input.orderId
        ? [input.orderId]
        : [];
    if (ids.length === 0) {
      throw new Error("Provide either orderId or orderIds[]");
    }

    const orders = await OrdersModel.find({ _id: { $in: ids } });
    if (orders.length !== ids.length) {
      throw new Error("One or more orders not found");
    }

    if (orders.some((order) => order.status !== "pending" || order.paymentStatus === "completed")) {
      throw new Error("Only unpaid pending orders can be paid");
    }

    const sameUser = orders.every(
      (o) => String(o.user) === String(userId)
    );
    if (!sameUser) {
      throw new Error("Orders do not belong to the authenticated user");
    }

    const totalAmount = orders.reduce((sum, o) => sum + o.totalPrice, 0);
    const primary = orders[0];
    const transactionId = `MOCK-${primary._id}-${randomUUID()}`;

    const payment = await PaymentModel.create({
      orderId: primary._id,
      orderIds: orders.map((o) => o._id),
      userId,
      amount: totalAmount,
      currency: "BDT",
      transactionId,
      status: "completed",
      paymentMethod: "mock",
      sslcommerzResponse: { mock: true, at: new Date().toISOString() },
    });

    const paidIds = orders.map((o) => o._id);

    await OrdersModel.updateMany(
      { _id: { $in: paidIds } },
      { $set: { status: "confirmed", paymentStatus: "completed" } }
    );

    // Cancel every OTHER pending order for this user — same cleanup as real
    // payment so the pending list isn't left with stale rows.
    const cancelResult = await OrdersModel.updateMany(
      {
        user: userId,
        status: "pending",
        _id: { $nin: paidIds },
      },
      { $set: { status: "canceled", paymentStatus: "cancelled" } }
    );

    return {
      success: true,
      message: "Mock payment completed",
      transactionId,
      totalAmount,
      orderIds: paidIds,
      paymentId: payment._id,
      cancelledStalePending: cancelResult.modifiedCount,
    };
  },

  // Get payment history for user
  async getPaymentHistory(userId: string, page: number = 1, limit: number = 10) {
    try {
      page = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
      limit = Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 10;
      const skip = (page - 1) * limit;

      const payments = await PaymentModel.find({ userId })
        .populate("orderId")
        .populate("orderIds")
        .select("-sslcommerzResponse")
        .skip(skip)
        .limit(limit)
        .sort({ createdAt: -1 });

      const total = await PaymentModel.countDocuments({ userId });

      return {
        success: true,
        data: payments,
        meta: {
          total,
          page,
          limit,
          pages: Math.ceil(total / limit),
        },
      };
    } catch (error: any) {
      throw new Error(`Failed to fetch payment history: ${error.message}`);
    }
  },

  async getPaymentSummary(userId: string) {
    const grouped = await PaymentModel.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(userId) } },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
        },
      },
    ]);

    const counts = { completed: 0, pending: 0, failed: 0, cancelled: 0, all: 0 };
    for (const row of grouped) {
      if (row._id in counts && row._id !== "all") {
        counts[row._id as keyof Omit<typeof counts, "all">] = row.count;
        counts.all += row.count;
      }
    }

    return counts;
  },

  // Get single payment details
  async getPaymentDetails(paymentId: string, userId: string) {
    try {
      const payment = await PaymentModel.findOne({ _id: paymentId, userId })
        .select("-sslcommerzResponse")
        .populate("orderId userId");

      if (!payment) {
        throw new Error("Payment not found");
      }

      return {
        success: true,
        data: payment,
      };
    } catch (error: any) {
      throw new Error(`Failed to fetch payment details: ${error.message}`);
    }
  },

  // Handle payment failure
  async handlePaymentFailure(transactionId: string) {
    try {
      const payment = await PaymentModel.findOneAndUpdate(
        { transactionId, status: { $ne: "completed" } },
        { $set: { status: "failed", verificationPending: false } },
        { new: true }
      );

      if (!payment) {
        const existing = await PaymentModel.findOne({ transactionId });
        if (existing?.status === "completed") {
          return { success: true, message: "Payment was already completed", payment: existing };
        }
        throw new Error("Payment record not found");
      }

      return {
        success: false,
        message: "Payment failed",
        payment,
      };
    } catch (error: any) {
      throw new Error(`Payment failure handling error: ${error.message}`);
    }
  },

  // Handle payment cancellation
  async handlePaymentCancellation(transactionId: string) {
    try {
      const payment = await PaymentModel.findOneAndUpdate(
        { transactionId, status: { $ne: "completed" } },
        { $set: { status: "cancelled", verificationPending: false } },
        { new: true }
      );

      if (!payment) {
        const existing = await PaymentModel.findOne({ transactionId });
        if (existing?.status === "completed") {
          return { success: true, message: "Payment was already completed", payment: existing };
        }
        throw new Error("Payment record not found");
      }

      return {
        success: false,
        message: "Payment cancelled",
        payment,
      };
    } catch (error: any) {
      throw new Error(`Payment cancellation handling error: ${error.message}`);
    }
  },
};
