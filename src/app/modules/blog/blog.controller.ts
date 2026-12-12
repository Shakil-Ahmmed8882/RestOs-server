import httpStatus from "http-status";
import catchAsync from "../../utils/catchAsync";
import sendResponse from "../../utils/sendResponse";
import { blogServices, type BlogActor } from "./blog.service";

// Controller to create a new blog
const handleCreateBlog = catchAsync(async (req, res) => {
  const blog = req.body;
  const file = req.file;
  const userId = req.user?.userId || req.user?._id;
  if (!userId) {
    res.status(httpStatus.UNAUTHORIZED).json({ success: false, message: "User not authenticated" });
    return;
  }

  const result = await blogServices.createBlog(
    file,
    blog,
    String(userId),
    String(req.user?.role ?? ""),
  );

  sendResponse(res, {
    statusCode: httpStatus.CREATED,
    success: true,
    message: "Blog created successfully",
    data: result,
  });
});

// Controller to get all blogs with query options
const handleGetAllBlogs = catchAsync(async (req, res) => {
  const data = await blogServices.getAllBlogs(req.query, req.user as unknown as BlogActor);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "All blogs retrieved successfully",
    meta: data.meta,
    data: data.result,
  });
});

// Controller to get a single blog by ID
const handleGetBlogById = catchAsync(async (req, res) => {
  const { id } = req.params;
  const result = await blogServices.getBlogById(id, req.user as unknown as BlogActor);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Blog retrieved successfully",
    data: result,
  });
});

// Controller to update a blog by ID
const handleUpdateBlogById = catchAsync(async (req, res) => {
  const { id } = req.params;
  const payload = req.body;
  const result = await blogServices.updateBlogById(id, payload, req.user as unknown as BlogActor);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Blog updated successfully",
    data: result,
  });
});

// Controller to delete a blog by ID
const handleDeleteBlogById = catchAsync(async (req, res) => {
  const { id } = req.params;
  await blogServices.deleteBlogById(id, req.user as unknown as BlogActor);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    data: {},
    message: "Blog deleted successfully",
  });
});

const resolveSelfId = (req: any): string => {
  return req.user?.userId || req.user?._id;
};

// My blogs — author resolved from JWT
const handleGetMyBlogs = catchAsync(async (req, res) => {
  const userId = resolveSelfId(req);
  const data = await blogServices.getMyBlogs(userId, req.query as Record<string, unknown>);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Your blogs retrieved successfully",
    meta: data.meta,
    data: data.result,
  });
});

// My blog stats — per-status counts + engagement totals + 5 recent
const handleGetMyBlogsStats = catchAsync(async (req, res) => {
  const userId = resolveSelfId(req);
  const data = await blogServices.getMyBlogsStats(userId);

  sendResponse(res, {
    statusCode: httpStatus.OK,
    success: true,
    message: "Your blog stats retrieved successfully",
    data,
  });
});

export const blogControllers = {
  handleCreateBlog,
  handleGetAllBlogs,
  handleGetBlogById,
  handleUpdateBlogById,
  handleDeleteBlogById,
  handleGetMyBlogs,
  handleGetMyBlogsStats,
};
