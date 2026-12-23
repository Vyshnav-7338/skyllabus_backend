const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const Product = require("../models/Product");
const VideoProgress = require("../models/VideoProgress");
const Enrollment = require("../models/Enrollment");
const ModuleAssessment = require("../models/ModuleAssessment");
const AssessmentProgress = require("../models/AssessmentProgress");
const { requiredAssessments, gradeAssessment, syncCourseProgress } = require("../models/courseProgress");
const { sendApiError } = require("../utils/api-error");

const router = express.Router();
JWT_SECRET='local-development-secret-change-before-production'

async function requireAuth(req, res, next) {
  try {
    const header = String(req.headers.authorization || "");
    if (!header.startsWith("Bearer ")) return res.status(401).json({ success: false, message: "Authentication required" });
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    const user = await User.findById(payload.id);
    if (!user || user.status === "disabled") return res.status(401).json({ success: false, message: "User is unavailable" });
    req.user = user;
    return next();
  } catch (_error) {
    return res.status(401).json({ success: false, message: "Invalid or expired token" });
  }
}

async function saveProgress(req, res, product, nested) {
  const enrollment = await Enrollment.findOne({ user: req.user._id, product: product._id, status: { $ne: "cancelled" } });
  if (!enrollment) return res.status(403).json({ success: false, message: "Enroll in this course to save progress" });
  const currentTime = Number(req.body.currentTime);
  const duration = Number(req.body.duration);
  if (!Number.isFinite(currentTime) || !Number.isFinite(duration) || currentTime < 0 || duration <= 0) {
    return res.status(400).json({ success: false, message: "Valid currentTime and duration are required" });
  }
  const position = Math.min(currentTime, duration);
  const completed = position >= duration;
  const progressPercentage = completed ? 100 : Math.min(99.99, Number((position / duration * 100).toFixed(2)));
  const now = new Date();
  const filter = { user: req.user._id, product: product._id, videoId: nested.video._id };
  const update = {
    $set: {
      moduleId: nested.module?._id || null,
      chapterId: nested.chapter?._id || null,
      currentTime: position,
      duration,
      started: true,
      lastWatchedAt: now,
    },
    $max: { progressPercentage, completed },
  };
  let progress;
  try {
    progress = await VideoProgress.findOneAndUpdate(filter, update, {
      returnDocument: "after", upsert: true, runValidators: true, setDefaultsOnInsert: false,
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    progress = await VideoProgress.findOneAndUpdate(filter, update, { returnDocument: "after", runValidators: true });
  }
  if (progress.completed && !progress.completedAt) {
    await VideoProgress.updateOne({ ...filter, completedAt: null }, { $set: { completedAt: now } });
    progress = await VideoProgress.findOne(filter);
  }
  const { course } = await syncCourseProgress(enrollment, product, true);
  return res.json({ success: true, message: "Video progress saved", data: { progress, course } });
}

router.put("/product/:productId/course-video/:videoId", requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.productId) || !mongoose.isValidObjectId(req.params.videoId)) {
      return res.status(400).json({ success: false, message: "Invalid course video ID" });
    }
    const product = await Product.findById(req.params.productId);
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });
    if (!product.courseVideo?.isPublished || product.courseVideo._id.toString() !== req.params.videoId) {
      return res.status(404).json({ success: false, message: "Course video not found" });
    }
    return await saveProgress(req, res, product, { module: null, chapter: null, video: product.courseVideo });
  } catch (error) {
    return sendApiError(res, error, { fallbackMessage: "Unable to save course video progress" });
  }
});

// Grade answers against the stored assessment, not a client-supplied score.
router.post("/product/:productId/assessment/:assessmentId/submit", requireAuth, async (req, res) => {
  try {
    const { productId, assessmentId } = req.params;
    if (![productId, assessmentId].every((id) => mongoose.isValidObjectId(id))) {
      return res.status(400).json({ success: false, message: "Invalid product or assessment ID" });
    }
    const [product, enrollment, separate] = await Promise.all([
      Product.findById(productId),
      Enrollment.findOne({ user: req.user._id, product: productId, status: { $ne: "cancelled" } }),
      ModuleAssessment.find({ product: productId }),
    ]);
    if (!product) return res.status(404).json({ success: false, message: "Product not found" });
    if (!enrollment) return res.status(403).json({ success: false, message: "Enroll in this course to submit assessments" });
    const required = requiredAssessments(product, separate).find(({ assessment }) => String(assessment._id) === assessmentId);
    if (!required) return res.status(404).json({ success: false, message: "Published assessment not found in this course" });
    const result = gradeAssessment(required.assessment, req.body.answers);
    const filter = { user: req.user._id, product: product._id, assessmentId: required.assessment._id };
    const now = new Date();
    const update = {
      $set: { moduleId: required.module._id, lastAttemptAt: now },
      $max: { score: result.score, passed: result.passed },
    };
    let record;
    try {
      record = await AssessmentProgress.findOneAndUpdate(filter, update, {
        returnDocument: "after", upsert: true, runValidators: true, setDefaultsOnInsert: false,
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      record = await AssessmentProgress.findOneAndUpdate(filter, update, { returnDocument: "after", runValidators: true });
    }
    if (record.passed && !record.passedAt) {
      await AssessmentProgress.updateOne({ ...filter, passedAt: null }, { $set: { passedAt: now } });
      record = await AssessmentProgress.findOne(filter);
    }
    const { course } = await syncCourseProgress(enrollment, product, true);
    return res.json({ success: true, message: "Assessment submitted", data: { result, assessmentProgress: record, course } });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    return sendApiError(res, error, { fallbackMessage: "Unable to submit assessment" });
  }
});

router.get("/product/:productId", requireAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.productId)) return res.status(400).json({ success: false, message: "Invalid product ID" });
    const [enrollment, product] = await Promise.all([
      Enrollment.findOne({ user: req.user._id, product: req.params.productId }),
      Product.findById(req.params.productId),
    ]);
    if (!enrollment || !product) return res.status(404).json({ success: false, message: "Enrollment not found" });
    if (enrollment.status === "cancelled") return res.status(403).json({ success: false, message: "Enrollment cancelled" });
    const { course, assessments, videos, results } = await syncCourseProgress(enrollment, product);
    const modules = requiredAssessments(product, assessments).map(({ module, assessment }) => ({
      moduleId: module._id, assessmentId: assessment._id,
      passed: course.passedAssessmentIds.includes(String(assessment._id)),
    }));
    const courseVideo = product.courseVideo ? {
      videoId: product.courseVideo._id,
      progress: videos.find((item) => String(item.videoId) === String(product.courseVideo._id)) || null,
    } : null;
    videos.sort((a, b) => new Date(b.lastWatchedAt) - new Date(a.lastWatchedAt));
    return res.json({ success: true, data: { enrollment, videos, courseVideo, modules, assessmentProgress: results, course } });
  } catch (error) {
    return sendApiError(res, error, { fallbackMessage: "Unable to load video progress" });
  }
});

module.exports = router;
