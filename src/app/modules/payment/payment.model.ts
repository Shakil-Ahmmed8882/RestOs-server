import mongoose, { Schema } from "mongoose";
import { TPayment } from "./payment.interface";

const PaymentSchema: Schema<TPayment> = new Schema(
  {
    orderId: {
      type: Schema.Types.ObjectId,
      ref: "Orders",
      required: true,
    },
    orderIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "Orders" }],
      default: [],
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    amount: {
      type: Number,
      required: true,
    },
    currency: {
      type: String,
      default: "BDT",
    },
    transactionId: {
      type: String,
      required: true,
      unique: true,
      maxlength: 30,
    },
    status: {
      type: String,
      enum: ["pending", "completed", "failed", "cancelled"],
      default: "pending",
    },
    verificationPending: {
      type: Boolean,
      default: false,
    },
    paymentMethod: {
      type: String,
      enum: ["sslcommerz", "bkash", "mock"],
      default: "sslcommerz",
    },
    bkashPaymentId: { type: String, sparse: true, index: true },
    sslcommerzResponse: {
      type: Schema.Types.Mixed,
    },
  },
  { timestamps: true }
);

const PaymentModel = mongoose.model<TPayment>("Payment", PaymentSchema);

export default PaymentModel;
