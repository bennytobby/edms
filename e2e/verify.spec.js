const { readFile } = require("node:fs/promises");
const { expect, test } = require("@playwright/test");
const { S3Client, CreateBucketCommand, HeadObjectCommand, PutBucketCorsCommand } = require("@aws-sdk/client-s3");
const bcrypt = require("bcrypt");
const { MongoClient } = require("mongodb");

const endpoint = "http://127.0.0.1:5012";
const bucket = "edms-e2e";
const s3 = new S3Client({
  endpoint,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
});
const mongo = new MongoClient(process.env.MONGO_CONNECTION_STRING || "mongodb://127.0.0.1:27017");
const db = mongo.db("edms_e2e");
const userid = "e2e_contributor";
const password = "local e2e contributor password";

test.beforeAll(async () => {
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  await s3.send(new PutBucketCorsCommand({
    Bucket: bucket,
    CORSConfiguration: { CORSRules: [{ AllowedOrigins: ["http://127.0.0.1:3312"], AllowedMethods: ["PUT"], AllowedHeaders: ["Content-Type"] }] },
  }));
  await db.collection("files").deleteMany({ uploadedBy: userid });
  await db.collection("users").replaceOne({ userid }, {
    userid,
    firstname: "Ada",
    lastname: "Lovelace",
    email: "contributor@example.test",
    role: "contributor",
    pass: await bcrypt.hash(password, 10),
  }, { upsert: true });
});

test.afterAll(async () => {
  await mongo.close();
  s3.destroy();
});

test("managed uploads round-trip through the test bucket", async ({ request }) => {
  const login = await request.post("/loginSubmit", {
    form: { userid, password },
    maxRedirects: 0,
  });
  expect(login.headers().location).toBe("/dashboard");

  for (const size of [12, 5 * 1024 * 1024 + 1]) {
    const filename = `managed ${size}.txt`;
    const mimetype = "text/plain";
    const content = Buffer.alloc(size, "a");
    const upload = await request.post("/upload", {
      multipart: {
        document: { name: filename, mimeType: mimetype, buffer: content },
        category: "documents",
      },
    });
    expect(upload.ok()).toBe(true);
    expect(await upload.text()).toContain("Upload Successful");

    const managed = await db.collection("files").findOne({ uploadedBy: userid, originalName: filename });
    expect(managed.filename.replace(/^\d+_/, "")).toBe(filename);
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: managed.filename }));
    expect(head.ContentType).toBe(mimetype);
    if (size === 12) {
      expect(managed.s3Url).toBe(`${endpoint}/${bucket}/${encodeURIComponent(managed.filename)}`);
    } else {
      // Multipart Location comes from the S3 service.
      expect(decodeURI(managed.s3Url)).toBe(`http://${bucket}.s3.amazonaws.com/${managed.filename}`);
      expect(head.ETag).toMatch(/-2"$/);
    }

    const download = await request.get(`/download/${encodeURIComponent(managed.filename)}`);
    expect(download.ok()).toBe(true);
    expect(download.headers()["content-disposition"]).toBe(`attachment; filename="${filename}"`);
    expect((await download.body()).equals(content)).toBe(true);
  }
});

test("signed uploads preserve the PUT contract and stored reference", async ({ request }) => {
  const login = await request.post("/loginSubmit", {
    form: { userid, password },
    maxRedirects: 0,
  });
  expect(login.headers().location).toBe("/dashboard");

  const originalName = "signed + report.txt";
  const mimetype = "text/plain";
  const signed = await request.post("/api/get-signed-url", {
    data: { filename: originalName, contentType: mimetype },
  });
  expect(signed.ok()).toBe(true);
  const { signedUrl, s3Key, fields } = await signed.json();
  expect(s3Key).toMatch(/^\d+_signed \+ report\.txt$/);
  expect(fields).toEqual({ key: s3Key, "Content-Type": mimetype });
  const url = new URL(signedUrl);
  expect(url.origin).toBe(endpoint);
  expect(decodeURIComponent(url.pathname)).toBe(`/${bucket}/${s3Key}`);
  expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
  expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-type;host");

  const content = "Signed PUT from Playwright";
  const put = await request.put(signedUrl, {
    headers: { "Content-Type": fields["Content-Type"] },
    data: content,
  });
  expect(put.ok()).toBe(true);
  const confirmed = await request.post("/api/confirm-upload", { data: { s3Key, originalName } });
  expect(confirmed.ok()).toBe(true);
  const direct = await db.collection("files").findOne({ filename: s3Key });
  expect(direct).toMatchObject({
    originalName,
    mimetype,
    size: Buffer.byteLength(content),
    s3Url: `https://${bucket}.s3.us-east-1.amazonaws.com/${s3Key}`,
  });

  const preview = await request.get(`/view/${encodeURIComponent(s3Key)}`);
  expect(preview.ok()).toBe(true);
  expect(preview.headers()["content-type"]).toBe(mimetype);
  expect(preview.headers()["content-disposition"]).toBe(`inline; filename="${originalName}"`);
  expect(await preview.text()).toBe(content);
});

test("verify a contributor can upload and download from the dashboard", async ({ page }, testInfo) => {
  await page.goto("/login");
  await page.getByLabel("User ID").fill(userid);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign In" }).click();
  await expect(page.getByText("Welcome, Ada")).toBeVisible();

  const originalName = "direct + report.txt";
  const mimetype = "text/plain";
  const directContent = "Direct upload from Playwright";
  await page.getByLabel("Select File").setInputFiles({
    name: originalName, mimeType: mimetype, buffer: Buffer.from(directContent),
  });
  await page.getByLabel("Category").selectOption("documents");
  await page.getByRole("button", { name: "Upload File" }).click();
  await expect(page.getByRole("heading", { name: originalName })).toBeVisible();
  const { filename: s3Key } = await db.collection("files").findOne({ uploadedBy: userid, originalName });
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download", exact: true }).and(
    page.locator(`a[href="/download/${encodeURIComponent(s3Key)}"]`),
  ).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe(originalName);
  expect(await readFile(await download.path(), "utf8")).toBe(directContent);
  await page.screenshot({ path: testInfo.outputPath("dashboard-desktop.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath("dashboard-phone.png") });

  const preview = await page.goto(`/view/${encodeURIComponent(s3Key)}`);
  expect(preview.status()).toBe(200);
  expect(preview.headers()["content-type"]).toContain(mimetype);
  expect(preview.headers()["content-disposition"]).toBe(`inline; filename="${originalName}"`);
  await expect(page.getByText(directContent)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("preview.png") });
});
