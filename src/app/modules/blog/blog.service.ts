import QueryBuilder from "../../builder/QueryBuilder";
import BlogModel from "./blog.model";
import { IBlog } from "./blog.interface";
import {
  uploadToCloudinary,
  deleteFromCloudinary,
} from "../media-management";
import { searchableFields } from "./blog.constant";
import mongoose from "mongoose";
import createAnalyticsRecord from "../analytics/analytics.service";
import UserModel from "../user/user.model";
import AppError from "../../errors/AppError";
import httpStatus from "http-status";
import { USER_ROLE } from "../../constants";

export type BlogActor = { userId?: string; role?: string } | undefined;

const isBlogAdmin = (actor: BlogActor) => actor?.role === USER_ROLE.ADMIN;
const ownsBlog = (blog: IBlog, actor: BlogActor) =>
  !!actor?.userId && String(blog.author?.user) === String(actor.userId);

const buildBlogPublicId = (authorName: string, title: string) =>
  `blog-${authorName}-${title}-${Date.now()}`;

const createBlog = async (
  file: Express.Multer.File | undefined,
  payload: IBlog,
  authorId: string,
  authorRole: string,
) => {
  const session = await mongoose.startSession();
  let uploadedPublicIdForRollback: string | undefined;
  session.startTransaction();

  try {
    const user = await UserModel.findById(authorId).session(session);
    if (!user) {
      throw new AppError(httpStatus.NOT_FOUND, "Author account was not found");
    }

    const blogPayload: IBlog = {
      ...payload,
      author: { user: String(user._id), name: user.name },
      status: authorRole === USER_ROLE.ADMIN ? payload.status : "pending",
    };

    if (file?.buffer) {
      const uploaded = await uploadToCloudinary({
        fileBuffer: file.buffer,
        folder: "blogs",
        publicId: buildBlogPublicId(user.name, blogPayload.title),
      });
      blogPayload.image = uploaded.url;
      blogPayload.imagePublicId = uploaded.public_id;
      uploadedPublicIdForRollback = uploaded.public_id;
    }

    const blogData = await BlogModel.create([blogPayload], { session });

    await createAnalyticsRecord(
      {
        resourceName: blogPayload.title,
        userName: user?.name,
        blog: blogData[0]._id,
        description: `${user.name} Created a blog: ${blogPayload.title}`,
        user: new mongoose.Types.ObjectId(authorId),
        actionType: "blog",
      },
      session,
    );

    await session.commitTransaction();
    return blogData;
  } catch (error: any) {
    await session.abortTransaction();
    if (uploadedPublicIdForRollback) {
      await deleteFromCloudinary(uploadedPublicIdForRollback);
    }
    console.error("Error creating blog:", error.message);
    throw error;
  } finally {
    session.endSession();
  }
};

const getAllBlogs = async (query: Record<string, unknown>, actor?: BlogActor) => {
  const filters = { ...query };
  const isAdmin = isBlogAdmin(actor);

  // Public visitors may request approved posts only. Never let a supplied
  // status or isDeleted parameter widen this base filter.
  if (!isAdmin) {
    delete filters.status;
    delete filters.isDeleted;
    delete filters["author.user"];
    delete filters.user;
  } else if (filters.user) {
    filters["author.user"] = new mongoose.Types.ObjectId(`${filters.user}`);
    delete filters.user;
  }

  delete filters.isDeleted;
  const baseFilter: Record<string, unknown> = {
    isDeleted: { $ne: true },
    ...(!isAdmin ? { status: "approved" } : {}),
  };

  const blogQuery = new QueryBuilder(BlogModel.find(baseFilter), filters)
    .search(searchableFields)
    .filter()
    .sort()
    .paginate();

  const result = await blogQuery.modelQuery.populate("author.user");
  const meta = await blogQuery.countTotal();

  return { result, meta };
};

const getBlogById = async (id: string, actor?: BlogActor) => {
  const blog = await BlogModel.findById(id);
  if (!blog || blog.isDeleted) throw new AppError(httpStatus.NOT_FOUND, "Blog not found");
  if (blog.status !== "approved" && !isBlogAdmin(actor) && !ownsBlog(blog, actor)) {
    throw new AppError(httpStatus.NOT_FOUND, "Blog not found");
  }
  return blog;
};

const updateBlogById = async (id: string, payload: Partial<IBlog>, actor?: BlogActor) => {
  const existingBlog = await BlogModel.findById(id);
  if (!existingBlog) throw new AppError(httpStatus.NOT_FOUND, "Blog not found");
  if (!isBlogAdmin(actor) && !ownsBlog(existingBlog, actor)) {
    throw new AppError(httpStatus.FORBIDDEN, "You cannot update this blog");
  }

  const safePayload = { ...payload };
  if (!isBlogAdmin(actor)) {
    delete safePayload.status;
    delete safePayload.isDeleted;
    delete safePayload.author;
    delete safePayload.upvotes;
    delete safePayload.downvotes;
    delete safePayload.commentsCount;
  }

  return await BlogModel.findByIdAndUpdate(id, safePayload, { new: true });
};

const deleteBlogById = async (id: string, actor?: BlogActor) => {
  const blog = await BlogModel.findById(id);
  if (!blog) throw new AppError(httpStatus.NOT_FOUND, "Blog not found");
  if (!isBlogAdmin(actor) && !ownsBlog(blog, actor)) {
    throw new AppError(httpStatus.FORBIDDEN, "You cannot delete this blog");
  }

  const deleted = await BlogModel.findByIdAndDelete(id);

  if (deleted?.imagePublicId) {
    await deleteFromCloudinary(deleted.imagePublicId);
  }

  return deleted;
};

/**
 * Paginated, filterable, searchable list of one user's own blogs. Filters
 * out soft-deleted blogs by default. Supports searchTerm, status filter,
 * sort, page, limit, fields via QueryBuilder.
 */
const getMyBlogs = async (
  userId: string,
  query: Record<string, unknown>
) => {
  const baseFilter: Record<string, unknown> = {
    "author.user": new mongoose.Types.ObjectId(userId),
    isDeleted: { $ne: true },
  };

  // Let the caller opt-in to soft-deleted blogs (e.g. a "Trash" tab)
  if (query.includeDeleted === "true") {
    delete baseFilter.isDeleted;
    delete query.includeDeleted;
  }

  const blogQuery = new QueryBuilder(BlogModel.find(baseFilter), query)
    .search(searchableFields)
    .filter()
    .sort()
    .paginate()
    .fields();

  const meta = await blogQuery.countTotal();
  const result = await blogQuery.modelQuery;
  return { meta, result };
};

/**
 * Per-status counts + lifetime engagement totals for one user's blogs.
 * Drives the tab badges (Pending/Approved/Test-approved) and the
 * "Blogger stats" dashboard card.
 */
const getMyBlogsStats = async (userId: string) => {
  const uid = new mongoose.Types.ObjectId(userId);

  const [rows, latest] = await Promise.all([
    BlogModel.aggregate([
      { $match: { "author.user": uid, isDeleted: { $ne: true } } },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          upvotes: { $sum: "$upvotes" },
          downvotes: { $sum: "$downvotes" },
          commentsReceived: { $sum: "$commentsCount" },
        },
      },
    ]),
    BlogModel.find(
      { "author.user": uid, isDeleted: { $ne: true } },
      { title: 1, status: 1, upvotes: 1, downvotes: 1, commentsCount: 1, image: 1, createdAt: 1 }
    )
      .sort({ createdAt: -1 })
      .limit(5),
  ]);

  const empty = { count: 0, upvotes: 0, downvotes: 0, commentsReceived: 0 };
  const byStatus: Record<string, typeof empty> = {
    pending: { ...empty },
    approved: { ...empty },
    "test-approved": { ...empty },
  };
  for (const r of rows) {
    if (r._id && byStatus[r._id]) {
      byStatus[r._id] = {
        count: r.count,
        upvotes: r.upvotes ?? 0,
        downvotes: r.downvotes ?? 0,
        commentsReceived: r.commentsReceived ?? 0,
      };
    }
  }

  const totalBlogs = rows.reduce((a, r) => a + r.count, 0);
  const totalUpvotes = rows.reduce((a, r) => a + (r.upvotes ?? 0), 0);
  const totalDownvotes = rows.reduce((a, r) => a + (r.downvotes ?? 0), 0);
  const totalCommentsReceived = rows.reduce(
    (a, r) => a + (r.commentsReceived ?? 0),
    0
  );

  return {
    totalBlogs,
    totalUpvotes,
    totalDownvotes,
    totalCommentsReceived,
    netVotes: totalUpvotes - totalDownvotes,
    byStatus,
    recent: latest,
  };
};

export const blogServices = {
  createBlog,
  getAllBlogs,
  getBlogById,
  updateBlogById,
  deleteBlogById,
  getMyBlogs,
  getMyBlogsStats,
};
