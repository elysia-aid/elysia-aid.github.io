import { base64ToBytes } from "./bytes.js";

/**
 * AWS Nitro Enclaves 루트 인증서(G1)를 코드에 고정한다(이슈 #156, 자동 실행 E4).
 *
 * - 출처: AWS 문서 "Verifying the root of trust"(https://docs.aws.amazon.com/enclaves/latest/user/verify-root.html)의
 *   AWS_NitroEnclaves_Root-G1.zip 안 root.pem. 주체 CN=aws.nitro-enclaves, O=Amazon, OU=AWS, C=US,
 *   유효 기간 2019-10-28 13:28:05Z ~ 2049-10-28 14:28:05Z, P-384.
 * - SHA-256 지문(DER): 64:1A:03:21:A3:E2:44:EF:E4:56:46:31:95:D6:06:31:7E:D7:CD:CC:3C:17:56:E0:98:93:F3:C6:8F:79:BB:5B
 *   (AWS 문서에 적힌 값과 같다. 개발 인스턴스에서 받은 실제 증명 문서의 cabundle[0]과 바이트가 같다는 것을
 *   packages/enclave/test/real-attestation.test.ts가 확인하고, 지문은 packages/shared/test/nitro-verify.test.ts가 확인한다)
 * - 이 값을 바꾸면 금고가 믿는 하드웨어 뿌리가 바뀐다. 바꾸려면 사람 리뷰와 새 금고 버전이 필요하다.
 */
export const AWS_NITRO_ROOT_G1_SHA256 = "641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b";

const AWS_NITRO_ROOT_G1_BASE64 =
  "MIICETCCAZagAwIBAgIRAPkxdWgbkK/hHUbMtOTn+FYwCgYIKoZIzj0EAwMwSTELMAkGA1UEBhMCVVMxDzANBgNVBAoMBkFtYXpvbjEMMAoGA1UECwwDQVdTMRswGQYDVQQDDBJhd3Mubml0cm8tZW5jbGF2ZXMwHhcNMTkxMDI4MTMyODA1WhcNNDkxMDI4MTQyODA1WjBJMQswCQYDVQQGEwJVUzEPMA0GA1UECgwGQW1hem9uMQwwCgYDVQQLDANBV1MxGzAZBgNVBAMMEmF3cy5uaXRyby1lbmNsYXZlczB2MBAGByqGSM49AgEGBSuBBAAiA2IABPwCVOumCMHzaHDimtqQvkY4MpJzbolL//Zy2YlES1BR5TSksfbb48C8WBoyt7F2Bw7eEtaaP+ohG2bnUs990d0JX28TcPQXCEPZ3BABIeTPYwEoCWZEh8l5YoQwTcU/9KNCMEAwDwYDVR0TAQH/BAUwAwEB/zAdBgNVHQ4EFgQUkCW1DdkFR+eWw5b6cp3PmanfS5YwDgYDVR0PAQH/BAQDAgGGMAoGCCqGSM49BAMDA2kAMGYCMQCjfy+Rocm9Xue4YnwWmNJVA44fA0P5W2OpYow9OYCVRaEevL8uO1XYru5xtMPWrfMCMQCi85sWBbJwKKXdS6BptQFuZbT73o/gBh1qUxl/nNr12UO8Yfwr6wPLb+6NIwLz3/Y=";

/** 고정 루트 인증서 DER(호출마다 새 사본) */
export function awsNitroRootG1(): Uint8Array {
  return base64ToBytes(AWS_NITRO_ROOT_G1_BASE64);
}
