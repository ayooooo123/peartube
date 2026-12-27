import XCTest
@testable import PearTube

final class DeviceNoteTests: XCTestCase {
    func testADeviceListNamesNoRoleAndMarksLimitedRecords() {
        XCTAssertEqual(deviceNote(role: "owner", isSelf: true, named: false), "")
        XCTAssertEqual(deviceNote(role: "owner", isSelf: true, named: true), "This device")
        XCTAssertEqual(deviceNote(role: "owner", isSelf: false, named: true), "")
        XCTAssertEqual(deviceNote(role: "mod", isSelf: false, named: true), "Limited access")
        XCTAssertEqual(deviceNote(role: "writer", isSelf: true, named: true), "This device · Limited access")
    }
}
