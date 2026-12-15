import Foundation
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

/// A failed job whose files are saved only waits for its import: it offers no Retry, and a Retry reply that leaves a job
/// stopped gives its reason, not "Resuming". A failed job that is not saved still offers Retry.
final class AcquireJobRetryTests: XCTestCase {
    private func job(_ json: String) throws -> AcquireJob {
        try JSONDecoder().decode(AcquireJob.self, from: Data(json.utf8))
    }

    func testSavedFailedJobOffersNoRetryAndARefusedRetryGivesItsReason() throws {
        let error = "Moving the saved files into the import folder failed: disk is full. The app tries again when it restarts."
        let saved = try job("""
        {"id": "a", "plugin": "soulseek", "status": "failed", "saved": true, "error": "\(error)"}
        """)
        XCTAssertTrue(saved.saved, "the reply's saved flag is read")
        XCTAssertFalse(saved.canRetry, "a saved job offers no Retry")
        XCTAssertEqual(saved.retryRefusal, error, "a refused Retry gives the job's reason")

        let savedNoReason = try job(#"{"id": "b", "plugin": "soulseek", "status": "failed", "saved": true}"#)
        XCTAssertEqual(savedNoReason.retryRefusal, "This download cannot be retried.")
    }

    func testFailedJobsThatAreNotSavedStillOfferRetry() throws {
        XCTAssertTrue(try job(#"{"id": "c", "plugin": "soulseek", "status": "failed"}"#).canRetry)
        XCTAssertTrue(try job(#"{"id": "d", "plugin": "youtube", "status": "failed", "retryable": true}"#).canRetry)
        XCTAssertFalse(try job(#"{"id": "e", "plugin": "http-acquire", "status": "failed"}"#).canRetry)
        XCTAssertFalse(try job(#"{"id": "f", "plugin": "soulseek", "status": "queued"}"#).canRetry)

        // A Retry reply for a job that runs again resumes it.
        for status in ["queued", "transferring", "running"] {
            let resumed = try job(#"{"id": "g", "plugin": "soulseek", "status": "\#(status)", "phase": "retrying"}"#)
            XCTAssertNil(resumed.retryRefusal, "\(status) runs again")
        }
    }
}
