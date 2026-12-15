import Foundation

/// Generic settings-parity surface (Jay's 2026-12-14 directive): the server owns the
/// field definitions (`GET /api/mobile/settings-definitions`, assembled from the web
/// Guardrails field defs plus supplementary defs for every other stored policy field),
/// and the phone renders editors from them over the existing `policy.patch` command.
/// The effective policy itself still comes from `GET /api/policy` (`FullPolicy`), now
/// carrying a `PolicyDocument` so any defined field can be read by dot path with the
/// overnight cap's set / cleared / absent tri-state preserved.

// MARK: - JSON value

/// A decoded JSON value.  Kept distinct from Swift optionals so an explicit `null`
/// in a payload (a CLEARED field) never collapses into a missing key (ABSENT) — the
/// distinction the overnight liquidity cap's tri-state (#5591) is built on.
enum JSONValue: Decodable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else if let value = try? container.decode([String: JSONValue].self) {
            self = .object(value)
        } else {
            throw DecodingError.dataCorruptedError(
                in: container,
                debugDescription: "Unsupported JSON value"
            )
        }
    }

    var boolValue: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    var numberValue: Double? {
        if case .number(let value) = self { return value }
        return nil
    }

    var stringValue: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    var arrayValue: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }

    var objectValue: [String: JSONValue]? {
        if case .object(let value) = self { return value }
        return nil
    }

    var isNull: Bool {
        if case .null = self { return true }
        return false
    }

    /// The `NSObject`-shaped value `JSONSerialization` / `[String: Any]` payloads want.
    var anyValue: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let value): return value
        case .number(let value): return value
        case .string(let value): return value
        case .array(let values): return values.map(\.anyValue)
        case .object(let values): return values.mapValues(\.anyValue)
        }
    }

    /// The string key a value contributes to a select's `looseRank` / `optionValues`
    /// lookup — the web classifier's `String(value)` (`""` for blank, `"true"` /
    /// `"false"` for booleans, no trailing `.0` for whole numbers).
    var stringKey: String {
        switch self {
        case .null: return ""
        case .bool(let value): return value ? "true" : "false"
        case .number(let value):
            if value.isFinite, value == value.rounded(), abs(value) < 9_007_199_254_740_992 {
                return String(Int(value))
            }
            return String(value)
        case .string(let value): return value
        case .array, .object: return ""
        }
    }
}

// MARK: - Policy document

/// Whether a dot path is missing from the policy payload, present with an explicit
/// null (cleared), or present with a value.  Generalizes the overnight cap's
/// set / cleared / unset tri-state to every field.
enum FieldPresence: Equatable {
    case absent
    case cleared
    case value(JSONValue)

    var jsonValue: JSONValue? {
        if case .value(let value) = self { return value }
        return nil
    }

    /// Present with a real value (not absent, not cleared).
    var isSet: Bool { jsonValue != nil }

    /// Absent and cleared both read as "no value" for display; they stay distinct
    /// for `expectedCurrent` (cleared asserts `NSNull()`, absent asserts nothing).
    var isAbsentOrNull: Bool { jsonValue == nil }
}

/// The raw `GET /api/policy` object, keyed by dot path.  `FullPolicy` decodes one
/// from the same payload as its typed fields, so generic editors and the classifier
/// read exactly what the server sent — including keys no typed field covers.
struct PolicyDocument: Equatable {
    let values: [String: JSONValue]

    init(values: [String: JSONValue] = [:]) {
        self.values = values
    }

    func presence(atPath path: String) -> FieldPresence {
        let parts = path.split(separator: ".").map(String.init)
        guard !parts.isEmpty else { return .absent }
        var current: JSONValue = .object(values)
        for (index, part) in parts.enumerated() {
            guard let object = current.objectValue, let next = object[part] else {
                return .absent
            }
            if next.isNull {
                // An explicit null at the leaf is the cleared state; a null
                // intermediate means nothing below it can be present.
                return index == parts.count - 1 ? .cleared : .absent
            }
            current = next
        }
        return .value(current)
    }

    func number(atPath path: String) -> Double? {
        presence(atPath: path).jsonValue?.numberValue
    }

    func bool(atPath path: String) -> Bool? {
        presence(atPath: path).jsonValue?.boolValue
    }

    func string(atPath path: String) -> String? {
        presence(atPath: path).jsonValue?.stringValue
    }

    func stringArray(atPath path: String) -> [String] {
        presence(atPath: path).jsonValue?.arrayValue?.compactMap(\.stringValue) ?? []
    }
}

// MARK: - Settings definitions payload

enum SettingsFieldKind: String, Decodable, Equatable {
    case money
    case pct
    case int
    case minutes
    case seconds
    case bool
    case select
    case text
    case model
    case indexList
    case symbolList
    case orderTypeList
    case numberMap
    case rotationPin
    case unknown

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try container.decode(String.self)
        self = SettingsFieldKind(rawValue: raw) ?? .unknown
    }
}

struct SettingsFieldOption: Decodable, Equatable, Identifiable {
    let value: String
    let label: String

    var id: String { value }
}

struct SettingsIndexOption: Decodable, Equatable, Identifiable {
    let id: String
    let label: String
}

/// One field's serialized definition, mirroring the web `FieldDef` plus the
/// precomputed clear effect and shipped default the classifier needs.
struct SettingsFieldDef: Decodable, Equatable, Identifiable {
    let path: String
    let label: String
    let kind: SettingsFieldKind
    let optional: Bool
    let hint: String?
    let options: [SettingsFieldOption]?
    /// Select only: string option value → typed draft value (e.g. `""` → null clears
    /// back to the global default, `"true"` / `"false"` → real booleans).
    let optionValues: [String: JSONValue]?
    /// Direction that loosens the cage: "up" / "down" for numbers, "on" / "off" for bools.
    let looserWhen: String?
    /// Select only: looseness rank per value (higher = looser).
    let looseRank: [String: Double]?
    let readOnly: Bool
    /// The `DEFAULT_POLICY` value at this path (`.null` when the default has none).
    let defaultValue: JSONValue
    /// What clearing does: "none" (not clearable), "off" (the guard turns off),
    /// "default" (the shipped default comes back), "staysCleared" (the stored null
    /// is itself the state, e.g. the overnight cap value).
    let clearEffect: String

    var id: String { path }

    init(
        path: String,
        label: String,
        kind: SettingsFieldKind,
        optional: Bool = false,
        hint: String? = nil,
        options: [SettingsFieldOption]? = nil,
        optionValues: [String: JSONValue]? = nil,
        looserWhen: String? = nil,
        looseRank: [String: Double]? = nil,
        readOnly: Bool = false,
        defaultValue: JSONValue = .null,
        clearEffect: String = "none"
    ) {
        self.path = path
        self.label = label
        self.kind = kind
        self.optional = optional
        self.hint = hint
        self.options = options
        self.optionValues = optionValues
        self.looserWhen = looserWhen
        self.looseRank = looseRank
        self.readOnly = readOnly
        self.defaultValue = defaultValue
        self.clearEffect = clearEffect
    }

    private enum CodingKeys: String, CodingKey {
        case path, label, kind, optional, hint, options, optionValues
        case looserWhen, looseRank, readOnly, defaultValue, clearEffect
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        path = try values.decode(String.self, forKey: .path)
        label = try values.decode(String.self, forKey: .label)
        kind = try values.decodeIfPresent(SettingsFieldKind.self, forKey: .kind) ?? .unknown
        optional = try values.decodeIfPresent(Bool.self, forKey: .optional) ?? false
        hint = try values.decodeIfPresent(String.self, forKey: .hint)
        options = try values.decodeIfPresent([SettingsFieldOption].self, forKey: .options)
        optionValues = try values.decodeIfPresent([String: JSONValue].self, forKey: .optionValues)
        looserWhen = try values.decodeIfPresent(String.self, forKey: .looserWhen)
        looseRank = try values.decodeIfPresent([String: Double].self, forKey: .looseRank)
        readOnly = try values.decodeIfPresent(Bool.self, forKey: .readOnly) ?? false
        if values.contains(.defaultValue), (try? values.decodeNil(forKey: .defaultValue)) != true {
            defaultValue = try values.decode(JSONValue.self, forKey: .defaultValue)
        } else {
            defaultValue = .null
        }
        clearEffect = try values.decodeIfPresent(String.self, forKey: .clearEffect) ?? "none"
    }
}

struct SettingsGroup: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
    let fields: [SettingsFieldDef]
}

struct SettingsDefinitions: Decodable, Equatable {
    let version: Int?
    let indices: [SettingsIndexOption]
    let orderTypes: [String]
    let groups: [SettingsGroup]

    private enum CodingKeys: String, CodingKey {
        case version, indices, orderTypes, groups
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        version = try values.decodeIfPresent(Int.self, forKey: .version)
        indices = try values.decodeIfPresent([SettingsIndexOption].self, forKey: .indices) ?? []
        orderTypes = try values.decodeIfPresent([String].self, forKey: .orderTypes) ?? []
        groups = try values.decodeIfPresent([SettingsGroup].self, forKey: .groups) ?? []
    }
}

// MARK: - Client + store

extension MobileAPIClient {
    /// `GET /api/mobile/settings-definitions` — same session auth as the snapshot.
    ///
    /// ACCESS NOTE for the parent lane: `get(_:)` is `private` in
    /// MobileAPIClient.swift, so this extension cannot compile until that one
    /// helper's access is widened to internal (drop the `private` on
    /// `func get<T: Decodable>(_ path: String, retries: Int = 2, timeout: TimeInterval = 30)`)
    /// or this method is moved into MobileAPIClient.swift beside `fullPolicy()`.
    /// Every other client read (`fullPolicy()`, `sourceFeatures()`) is exactly
    /// this one-liner over `get`.
    func settingsDefinitions() async throws -> SettingsDefinitions {
        try await get("/api/mobile/settings-definitions")
    }
}

extension MobileStore {
    /// Mirrors `fetchFullPolicy()`'s shape exactly: a passthrough to the client.
    /// `MobileStore` is an `@Observable` class, so an extension cannot add the
    /// stored `settingsDefinitions` property the brief sketched; views hold the
    /// result in their own `@State` (GuardrailsView does), which is also how
    /// `fullPolicy` itself is held there.
    func fetchSettingsDefinitions() async throws -> SettingsDefinitions {
        try await client.settingsDefinitions()
    }
}
