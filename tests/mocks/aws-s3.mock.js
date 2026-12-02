const actual = jest.requireActual('@aws-sdk/client-s3');

module.exports = {
    ...actual,
    S3Client: jest.fn(() => ({ send: jest.fn() }))
};
