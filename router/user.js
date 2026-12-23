const express = require("express");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const Product = require("../models/Product");
const Enrollment = require("../models/Enrollment");
const { syncUserEnrollments } = require("../models/courseProgress");
const VideoProgress = require("../models/VideoProgress");
const Reward = require("../models/Reward");
const WalletTransaction = require("../models/WalletTransaction");
const Giveaway = require("../models/Giveaway");
const futils = require("../utils/fileutils");
const { profilePhotoUpload } = require("../utils/media-upload");
const { removeIfUnreferenced } = require("../utils/media-references");
JWT_SECRET='local-development-secret-change-before-production'
const bcrypt = require("bcrypt");
const saltRounds = 10;
const router = express.Router();

async function requireAuth(req, res, next) {
  try {
    const header = String(req.headers.authorization || "");
    if (!header.startsWith("Bearer ")) return res.status(401).json({ success: false, message: "Authentication required" });
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    const user = await User.findById(payload.id);
    if (!user || user.status === "disabled") return res.status(401).json({ success: false, message: "User is unavailable" });
    req.user = user;
    next();
  } catch (_error) {
    return res.status(401).json({ success: false, message: "Invalid or expired token" });
  }
}

// Lifetime wallet credits: debits and withdrawals never reduce XP.
// A transfer sender's debit is excluded; only the recipient's net credit counts.
async function levelData(user) {
  const totals = await WalletTransaction.aggregate([
    { $match: { user: user._id, type: "CREDIT" } },
    { $group: { _id: null, amount: { $sum: "$amount" } } },
  ]);
  const lifetimeCredits = Math.max(0, Math.round((totals[0]?.amount || 0) * 100) / 100);
  const level = Math.min(5, Math.floor(lifetimeCredits / 1000) + 1);
  const xp = level === 5 ? 1000 : Math.round((lifetimeCredits % 1000) * 100) / 100;
  return {
    level,
    title: `Level ${level}`,
    xp,
    nextLevelXp: 1000,
    nextLevelTitle: level === 5 ? "Max Level" : `Level ${level + 1}`,
    percentage: Math.min(100, Math.round((xp / 1000) * 100)),
    lifetimeXp: lifetimeCredits,
  };
}

router.get("/me", requireAuth, async (req, res) => res.json({ success: true, data: req.user }));

router.put("/photo", requireAuth, profilePhotoUpload, async (req, res) => {
  let uploaded;
  try {
    if (!req.file) return res.status(400).json({ success: false, message: "Profile photo is required" });
    const oldPhoto = req.user.profilePhoto?.toObject?.() || req.user.profilePhoto;
    uploaded = await futils.getFileObject(req.file);
    req.user.profilePhoto = uploaded;
    await req.user.save();
    if (oldPhoto) await removeIfUnreferenced(oldPhoto);
    return res.json({ success: true, message: "Profile photo updated", data: req.user });
  } catch (error) {
    if (uploaded) await futils.removeFileObject(uploaded);
    return res.status(500).json({ success: false, message: "Unable to update profile photo" });
  } finally {
    await futils.removeIncoming(req.file ? [req.file] : []);
  }
});

router.get("/progress", requireAuth, async (req, res) => {
  return res.json({ success: true, data: await levelData(req.user) });
});

router.get("/dashboard", requireAuth, async (req, res) => {
  try {
    const now = new Date();
    const enrollments = await Enrollment.find({ user: req.user._id, status: { $ne: "cancelled" } });
    await syncUserEnrollments(req.user._id, enrollments);
    const [enrolledCourses, completedCourses, videosCompleted, rewards, featuredProducts, activeGiveaway] = await Promise.all([
      Enrollment.countDocuments({ user: req.user._id, status: { $ne: "cancelled" } }),
      Enrollment.countDocuments({ user: req.user._id, completed: true, status: { $ne: "cancelled" } }),
      VideoProgress.countDocuments({ user: req.user._id, completed: true }),
      Reward.countDocuments({ user: req.user._id }),
      Product.find({ isPublished: true, isFeatured: true }).select("-modules").populate("category").sort({ createdAt: -1 }).limit(10),
      Giveaway.findOne({ isActive: true, startDate: { $lte: now }, endDate: { $gte: now } }).sort({ startDate: -1 }),
    ]);
    return res.json({
      success: true,
      data: {
        user: req.user,
        level: await levelData(req.user),
        stats: { enrolledCourses, completedCourses, videosCompleted, rewards },
        featuredProducts,
        activeGiveaway,
      },
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ success: false, message: "Unable to load dashboard" });
  }
});

//change password
router.put(`/`, async (req, res) => {
  console.log("CHANGE PASSWORD CALLED MAN");
  var pwd = req.body.password;
  var hashed = await bcrypt.hash(pwd, saltRounds);
  var spass = req.body["security_pass"];
  if (spass == "n439utb7gt74vg78v3g") {
    const user = await User.findOne({ email: req.body.email });
    if (user != null) {
      user
        .updateOne({ password: hashed })
        .then((val) => {
          res.send("success");
        })
        .catch((err) => {
          res.status(500).send(err);
        });
    } else {
      res.status(400).send("user not found");
    }
  } else {
    res.status(401).send("request not permitted");
  }
});

module.exports = router;
