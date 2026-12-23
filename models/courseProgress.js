"use strict";

const ASSESSMENT_PASS_PERCENTAGE = 30;

// The separate ModuleAssessment collection is authoritative. Older products
// may still have an embedded assessment; use it only if no separate row exists.
function requiredAssessments(product, separate = []) {
  const byModule = new Map(separate.map((item) => [String(item.moduleId), item]));
  return (product?.modules || [])
    .filter((module) => module.isPublished !== false)
    .map((module) => ({
      module,
      assessment: byModule.get(String(module._id)) || module.assessment,
    }))
    .filter(({ assessment }) => assessment?._id && assessment.isPublished !== false);
}

function calculateCourseProgress(product, separate, videoProgress = [], assessmentProgress = []) {
  const video = product?.courseVideo;
  const totalVideos = video?._id && video.isPublished !== false ? 1 : 0;
  const completedVideos = totalVideos && videoProgress.some((item) => item.completed === true &&
    String(item.videoId) === String(video._id)) ? 1 : 0;
  const required = requiredAssessments(product, separate);
  const passed = new Set(assessmentProgress.filter((item) => item.passed === true).map((item) => String(item.assessmentId)));
  const totalAssessments = required.length;
  const completedAssessments = required.filter(({ assessment }) => passed.has(String(assessment._id))).length;
  const total = totalVideos + totalAssessments;
  const complete = completedVideos + completedAssessments;
  return {
    progress: total ? Math.floor(complete * 100 / total) : 0,
    completed: total > 0 && complete === total,
    totalVideos, completedVideos, totalAssessments, completedAssessments,
    passedAssessmentIds: required.filter(({ assessment }) => passed.has(String(assessment._id))).map(({ assessment }) => String(assessment._id)),
  };
}

function gradeAssessment(assessment, submittedAnswers) {
  const questions = assessment.questions || [];
  if (!questions.length) throw Object.assign(new Error("Assessment has no questions"), { statusCode: 400 });
  if (!Array.isArray(submittedAnswers) || submittedAnswers.length !== questions.length) {
    throw Object.assign(new Error("Answer every question"), { statusCode: 400 });
  }
  const submitted = new Map();
  for (const answer of submittedAnswers) {
    const id = String(answer?.questionId || "");
    if (!id || submitted.has(id)) throw Object.assign(new Error("Duplicate or invalid question"), { statusCode: 400 });
    submitted.set(id, answer.selectedOptionIndexes);
  }
  let correct = 0;
  const review = [];
  for (const question of questions) {
    const id = String(question._id);
    const count = question.options?.length || 0;
    const rawCorrect = Array.isArray(question.correctOptionIndexes)
      ? question.correctOptionIndexes : [question.correctAnswerIndex];
    const key = [...new Set(rawCorrect)].sort((a, b) => a - b);
    if (!key.length || key.some((value) => !Number.isInteger(value) || value < 0 || value >= count)) {
      throw Object.assign(new Error("Assessment answer key is not configured"), { statusCode: 409 });
    }
    const selected = submitted.get(id);
    if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
        selected.some((value) => !Number.isInteger(value) || value < 0 || value >= count)) {
      throw Object.assign(new Error("Invalid or unanswered question"), { statusCode: 400 });
    }
    if (selected.length === key.length && selected.every((value) => key.includes(value))) correct++;
    review.push({ questionId: id, correctOptionIndexes: key });
  }
  const score = Math.floor(correct * 100 / questions.length);
  const passingScore = ASSESSMENT_PASS_PERCENTAGE;
  return { score, passed: correct * 100 >= passingScore * questions.length, passingScore, correctAnswers: correct, totalQuestions: questions.length, review };
}

async function applyEnrollment(enrollment, course, touch = false) {
  if (!enrollment || enrollment.status === "cancelled") return course;
  const status = course.completed ? "completed" : "active";
  if (touch || enrollment.progress !== course.progress || enrollment.completed !== course.completed ||
      enrollment.status !== status || (course.completed ? !enrollment.completedAt : !!enrollment.completedAt)) {
    enrollment.progress = course.progress;
    enrollment.completed = course.completed;
    enrollment.status = status;
    enrollment.completedAt = course.completed ? enrollment.completedAt || new Date() : null;
    if (touch) enrollment.lastAccessedAt = new Date();
    await enrollment.save();
  }
  return course;
}

async function syncCourseProgress(enrollment, product, touch = false) {
  const ModuleAssessment = require("./ModuleAssessment");
  const VideoProgress = require("./VideoProgress");
  const AssessmentProgress = require("./AssessmentProgress");
  const filter = { user: enrollment.user, product: product._id };
  const [assessments, videos, results] = await Promise.all([
    ModuleAssessment.find({ product: product._id }),
    VideoProgress.find(filter),
    AssessmentProgress.find(filter),
  ]);
  const course = await applyEnrollment(enrollment, calculateCourseProgress(product, assessments, videos, results), touch);
  return { course, assessments, videos, results };
}

function groupByProduct(rows) {
  const grouped = new Map();
  for (const row of rows) {
    const key = String(row.product);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(row);
  }
  return grouped;
}

async function syncUserEnrollments(userId, enrollments) {
  const Product = require("./Product");
  const ModuleAssessment = require("./ModuleAssessment");
  const VideoProgress = require("./VideoProgress");
  const AssessmentProgress = require("./AssessmentProgress");
  const active = enrollments.filter((e) => e.product && e.status !== "cancelled");
  if (!active.length) return;
  const id = (e) => e.product._id || e.product;
  const ids = active.map(id);
  const [products, assessments, videos, results] = await Promise.all([
    Product.find({ _id: { $in: ids } }),
    ModuleAssessment.find({ product: { $in: ids } }),
    VideoProgress.find({ user: userId, product: { $in: ids }, completed: true }),
    AssessmentProgress.find({ user: userId, product: { $in: ids }, passed: true }),
  ]);
  const byId = new Map(products.map((p) => [String(p._id), p]));
  const byAssessment = groupByProduct(assessments);
  const byVideo = groupByProduct(videos);
  const byResult = groupByProduct(results);
  await Promise.all(active.map((e) => {
    const key = String(id(e));
    const product = byId.get(key);
    if (!product) return;
    return applyEnrollment(e, calculateCourseProgress(product, byAssessment.get(key), byVideo.get(key), byResult.get(key)));
  }));
}

async function syncProductEnrollments(product) {
  const Enrollment = require("./Enrollment");
  const ModuleAssessment = require("./ModuleAssessment");
  const VideoProgress = require("./VideoProgress");
  const AssessmentProgress = require("./AssessmentProgress");
  const [enrollments, assessments, videos, results] = await Promise.all([
    Enrollment.find({ product: product._id, status: { $ne: "cancelled" } }),
    ModuleAssessment.find({ product: product._id }),
    VideoProgress.find({ product: product._id, completed: true }),
    AssessmentProgress.find({ product: product._id, passed: true }),
  ]);
  const groupUsers = (rows) => {
    const byUser = new Map();
    for (const row of rows) {
      const id = String(row.user);
      if (!byUser.has(id)) byUser.set(id, []);
      byUser.get(id).push(row);
    }
    return byUser;
  };
  const byVideo = groupUsers(videos), byResult = groupUsers(results);
  await Promise.all(enrollments.map((e) => applyEnrollment(e,
    calculateCourseProgress(product, assessments, byVideo.get(String(e.user)), byResult.get(String(e.user))))));
}

module.exports = { ASSESSMENT_PASS_PERCENTAGE, requiredAssessments, calculateCourseProgress, gradeAssessment, applyEnrollment, syncCourseProgress, syncUserEnrollments, syncProductEnrollments };
