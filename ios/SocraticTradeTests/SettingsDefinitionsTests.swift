import XCTest
@testable import SocraticTrade

final class SettingsDefinitionsTests: XCTestCase {

    // MARK: - Definitions decode

    func testDefinitionsDecodeKindsOptionValuesAndLooseRank() throws {
        let json = """
        {
          "version": 1,
          "indices": [
            {"id": "sp500", "label": "S&P 500"},
            {"id": "nasdaq100", "label": "Nasdaq 100"}
          ],
          "orderTypes": ["market", "limit", "stop_market", "stop_limit"],
          "groups": [
            {
              "id": "essentials",
              "title": "Essentials",
              "fields": [
                {
                  "path": "maxDailyOrders",
                  "label": "Max opening orders per day",
                  "kind": "int",
                  "optional": false,
                  "looserWhen": "up",
                  "readOnly": false,
                  "defaultValue": 20,
                  "clearEffect": "none"
                },
                {
                  "path": "riskRules.stopLossPct",
                  "label": "Stop-loss (base %)",
                  "kind": "pct",
                  "optional": true,
                  "hint": "Fallback distance when ATR stops are off.",
                  "looserWhen": "up",
                  "readOnly": false,
                  "defaultValue": 5,
                  "clearEffect": "default"
                },
                {
                  "path": "triggerSettings.requireGreenApproval",
                  "label": "Green approval",
                  "kind": "select",
                  "optional": true,
                  "options": [
                    {"value": "", "label": "Use global"},
                    {"value": "true", "label": "On"},
                    {"value": "false", "label": "Off"}
                  ],
                  "optionValues": {"": null, "true": true, "false": false},
                  "readOnly": false,
                  "defaultValue": null,
                  "clearEffect": "off"
                },
                {
                  "path": "sellToFundBuy",
                  "label": "Sell to fund buys",
                  "kind": "select",
                  "optional": false,
                  "options": [
                    {"value": "close_only", "label": "Close only"},
                    {"value": "advisory", "label": "Advisory"}
                  ],
                  "looseRank": {"advisory": 1, "close_only": 0},
                  "readOnly": false,
                  "defaultValue": "close_only",
                  "clearEffect": "none"
                },
                {
                  "path": "runDuringExtendedHours",
                  "label": "Strategy run hours",
                  "kind": "bool",
                  "optional": false,
                  "readOnly": true,
                  "defaultValue": false,
                  "clearEffect": "none"
                }
              ]
            }
          ]
        }
        """
        let definitions = try JSONDecoder().decode(SettingsDefinitions.self, from: Data(json.utf8))

        XCTAssertEqual(definitions.version, 1)
        XCTAssertEqual(definitions.indices.map(\.id), ["sp500", "nasdaq100"])
        XCTAssertEqual(definitions.indices.map(\.label), ["S&P 500", "Nasdaq 100"])
        XCTAssertEqual(definitions.orderTypes, ["market", "limit", "stop_market", "stop_limit"])
        XCTAssertEqual(definitions.groups.count, 1)
        XCTAssertEqual(definitions.groups[0].title, "Essentials")

        let fields = definitions.groups[0].fields
        XCTAssertEqual(fields.count, 5)

        XCTAssertEqual(fields[0].kind, .int)
        XCTAssertEqual(fields[0].looserWhen, "up")
        XCTAssertEqual(fields[0].defaultValue, .number(20))
        XCTAssertFalse(fields[0].optional)

        XCTAssertEqual(fields[1].kind, .pct)
        XCTAssertTrue(fields[1].optional)
        XCTAssertEqual(fields[1].hint, "Fallback distance when ATR stops are off.")
        XCTAssertEqual(fields[1].clearEffect, "default")
        XCTAssertEqual(fields[1].defaultValue, .number(5))

        // optionValues: "" maps to an explicit null (clear), "true"/"false" to booleans.
        XCTAssertEqual(fields[2].optionValues?[""], .null)
        XCTAssertEqual(fields[2].optionValues?["true"], .bool(true))
        XCTAssertEqual(fields[2].optionValues?["false"], .bool(false))
        XCTAssertEqual(fields[2].options?.map(\.value), ["", "true", "false"])
        XCTAssertEqual(fields[2].defaultValue, .null)

        XCTAssertEqual(fields[3].looseRank, ["advisory": 1, "close_only": 0])
        XCTAssertEqual(fields[3].defaultValue, .string("close_only"))

        XCTAssertTrue(fields[4].readOnly)
        XCTAssertEqual(fields[4].kind, .bool)
    }

    func testDefinitionsDecodeToleratesMissingOptionalKeys() throws {
        let json = """
        {"groups": [{"id": "g", "title": "G", "fields": [
          {"path": "someField", "label": "Some field", "kind": "text"}
        ]}]}
        """
        let definitions = try JSONDecoder().decode(SettingsDefinitions.self, from: Data(json.utf8))
        XCTAssertNil(definitions.version)
        XCTAssertEqual(definitions.indices, [])
        XCTAssertEqual(definitions.orderTypes, [])
        let field = try XCTUnwrap(definitions.groups.first?.fields.first)
        XCTAssertEqual(field.kind, .text)
        XCTAssertFalse(field.optional)
        XCTAssertFalse(field.readOnly)
        XCTAssertEqual(field.defaultValue, .null)
        XCTAssertEqual(field.clearEffect, "none")
    }

    // MARK: - PolicyDocument

    func testPolicyDocumentNestedPathLookup() {
        let document = PolicyDocument(values: [
            "riskRules": .object(["stopLossPct": .number(5), "trailingStopPct": .number(3)]),
            "maxDailyOrders": .number(20)
        ])
        XCTAssertEqual(document.presence(atPath: "riskRules.stopLossPct"), .value(.number(5)))
        XCTAssertEqual(document.presence(atPath: "maxDailyOrders"), .value(.number(20)))
        XCTAssertEqual(document.number(atPath: "riskRules.trailingStopPct"), 3)
        XCTAssertEqual(document.presence(atPath: "riskRules.missing"), .absent)
        XCTAssertEqual(document.presence(atPath: "missing.deeper.path"), .absent)
    }

    func testPolicyDocumentDistinguishesAbsentClearedAndValue() {
        let document = PolicyDocument(values: [
            "clearedField": .null,
            "setField": .string("x"),
            "parent": .object(["child": .null])
        ])
        XCTAssertEqual(document.presence(atPath: "clearedField"), .cleared)
        XCTAssertEqual(document.presence(atPath: "parent.child"), .cleared)
        XCTAssertEqual(document.presence(atPath: "setField"), .value(.string("x")))
        XCTAssertEqual(document.presence(atPath: "neverThere"), .absent)
        XCTAssertTrue(FieldPresence.absent.isAbsentOrNull)
        XCTAssertTrue(FieldPresence.cleared.isAbsentOrNull)
        XCTAssertFalse(FieldPresence.value(.number(1)).isAbsentOrNull)
    }

    func testPolicyDocumentTypedHelpers() {
        let document = PolicyDocument(values: [
            "flag": .bool(true),
            "name": .string("abc"),
            "symbols": .array([.string("AAPL"), .string("MSFT"), .number(3)]),
            "amount": .number(42)
        ])
        XCTAssertEqual(document.bool(atPath: "flag"), true)
        XCTAssertEqual(document.string(atPath: "name"), "abc")
        XCTAssertEqual(document.number(atPath: "amount"), 42)
        XCTAssertEqual(document.stringArray(atPath: "symbols"), ["AAPL", "MSFT"])
        XCTAssertNil(document.number(atPath: "name"))
        XCTAssertNil(document.bool(atPath: "missing"))
        XCTAssertEqual(document.stringArray(atPath: "missing"), [])
    }

    // MARK: - FullPolicy document

    func testFullPolicyDecodesDocumentAndKeepsCapTriState() throws {
        let json = """
        {
          "strategyAuthority": "decide",
          "overnightLiquidityCapEnabled": true,
          "maxOrderPctOfOvernightVolume": null,
          "riskRules": {"stopLossPct": 5}
        }
        """
        let policy = try JSONDecoder().decode(FullPolicy.self, from: Data(json.utf8))
        XCTAssertEqual(policy.strategyAuthority, "decide")
        XCTAssertNil(policy.maxOrderPctOfOvernightVolume)
        XCTAssertTrue(policy.maxOrderPctOfOvernightVolumeCleared)
        XCTAssertEqual(policy.stopLossPct, 5)
        XCTAssertEqual(policy.document.number(atPath: "riskRules.stopLossPct"), 5)
        XCTAssertEqual(
            policy.document.presence(atPath: "maxOrderPctOfOvernightVolume"),
            .cleared
        )
        XCTAssertEqual(
            policy.document.presence(atPath: "overnightLiquidityCapEnabled"),
            .value(.bool(true))
        )
        XCTAssertEqual(policy.document.presence(atPath: "maxDailyOrders"), .absent)
    }

    func testFullPolicyDocumentWithStoredCapValue() throws {
        let json = """
        {"maxOrderPctOfOvernightVolume": 7.5}
        """
        let policy = try JSONDecoder().decode(FullPolicy.self, from: Data(json.utf8))
        XCTAssertEqual(policy.maxOrderPctOfOvernightVolume, 7.5)
        XCTAssertFalse(policy.maxOrderPctOfOvernightVolumeCleared)
        XCTAssertEqual(
            policy.document.presence(atPath: "maxOrderPctOfOvernightVolume"),
            .value(.number(7.5))
        )
    }
}
