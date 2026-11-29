import XCTest
@testable import MoteCore

final class CloudContractTests: XCTestCase {
    func testPairingRejectsURLAndUntrustedFields() throws {
        let id = "44444444-4444-4444-8444-444444444444"
        let proof = String(repeating: "a", count: 43)
        let raw = """
        {"type":"mote-cloud-pairing","version":1,"ticketId":"\(id)","claimSecret":"\(proof)"}
        """
        XCTAssertEqual(try PairingPayload.parse(raw).ticketId, id)
        XCTAssertThrowsError(try PairingPayload.parse("https://evil.test/" + raw))
        XCTAssertThrowsError(try PairingPayload.parse(raw.replacingOccurrences(of: "}", with: ",\"url\":\"https://evil.test\"}")))
        XCTAssertThrowsError(try PairingPayload.parse(raw.replacingOccurrences(of: proof, with: "123456")))
        XCTAssertThrowsError(try PairingPayload.parse(raw.replacingOccurrences(of: "\"version\":1", with: "\"version\":2")))
    }
    func testRoutesAreTrustedAndScoped() throws {
        let routes = try CloudRoutes(origin: XCTUnwrap(URL(string: "https://mote.test")))
        let id = try XCTUnwrap(UUID(uuidString: "44444444-4444-4444-8444-444444444444"))
        XCTAssertEqual(routes.lock(id).absoluteString, "https://mote.test/cloud/v1/devices/44444444-4444-4444-8444-444444444444/commands")
        XCTAssertEqual(routes.apple().path, "/cloud/v1/auth/apple")
        XCTAssertEqual(routes.pairingStart().path, "/cloud/v1/pairings/start")
        XCTAssertEqual(routes.revoke(id).path, "/cloud/v1/devices/44444444-4444-4444-8444-444444444444/revoke")
        for value in ["http://mote.test", "https://evil@mote.test", "https://mote.test/x", "https://mote.test?next=evil"] {
            XCTAssertThrowsError(try CloudRoutes(origin: XCTUnwrap(URL(string: value))))
        }
    }
    func testLockMappingRejectsMisleadingSuccess() throws {
        func body(_ state: String) -> Data { Data("{\"status\":\"\(state)\"}".utf8) }
        XCTAssertEqual(try CloudResponse.lock(status: 200, data: body("completed")), .completed)
        XCTAssertEqual(try CloudResponse.lock(status: 409, data: body("offline")), .offline)
        XCTAssertEqual(try CloudResponse.lock(status: 504, data: body("timeout")), .timeout)
        XCTAssertEqual(try CloudResponse.lock(status: 429, data: body("busy")), .busy)
        XCTAssertThrowsError(try CloudResponse.lock(status: 429, data: Data("{\"error\":\"rate_limited\"}".utf8))) { error in
            XCTAssertEqual(error as? CloudError, .rateLimited)
        }
        XCTAssertThrowsError(try CloudResponse.lock(status: 503, data: body("completed")))
        XCTAssertThrowsError(try CloudResponse.lock(status: 409, data: body("completed")))
    }
    func testActiveDeviceDoesNotDecodeAsPresence() throws {
        let data = Data("""
        {"id":"44444444-4444-4444-8444-444444444444","name":"PC","platform":"windows","status":"active"}
        """.utf8)
        let d = try JSONDecoder().decode(CloudDevice.self, from: data)
        XCTAssertEqual(d.status, "active")
        XCTAssertEqual(d.platform, "windows")
    }
}
