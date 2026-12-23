const mongoose = require("mongoose");

const assessmentProgressSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true, index: true },
  moduleId: { type: mongoose.Schema.Types.ObjectId, required: true },
  assessmentId: { type: mongoose.Schema.Types.ObjectId, required: true },
  score: { type: Number, min: 0, max: 100, default: 0 },
  passed: { type: Boolean, default: false },
  passedAt: { type: Date, default: null },
  lastAttemptAt: { type: Date, default: Date.now },
}, { timestamps: true });

// Retakes update the same record, so a passed assessment is counted only once.
assessmentProgressSchema.index({ user: 1, product: 1, assessmentId: 1 }, { unique: true });

module.exports = mongoose.model("AssessmentProgress", assessmentProgressSchema);
