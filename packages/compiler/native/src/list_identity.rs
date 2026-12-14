//! Optional lint: JSX rows produced by `.map(...)` have positional identity.
//! Removing or reordering such rows moves component state, focus, drafts and
//! in-flight work to a different row. Explicit `list(...)` keys rows instead.
use oxc::{
    ast::ast::*,
    ast_visit::{Visit, walk},
    semantic::Scoping,
    span::{GetSpan, Span},
    syntax::symbol::SymbolId,
};
use std::collections::HashSet;

const FORM_CONTROLS: [&str; 3] = ["input", "textarea", "select"];

/// Local names of runtime exports imported from the runtime package or its subpaths.
fn imported(program: &Program<'_>, import_source: &str, names: &[&str]) -> Vec<(String, String)> {
    let mut found = vec![];
    for statement in &program.body {
        let Statement::ImportDeclaration(import) = statement else {
            continue;
        };
        let Some(source) = import.source.value.as_str() else {
            continue;
        };
        if source != import_source && !source.starts_with(&format!("{import_source}/")) {
            continue;
        }
        for specifier in import.specifiers.iter().flatten() {
            if let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier
                && names.contains(&specifier.imported.name().as_str())
            {
                found.push((
                    specifier.imported.name().to_string(),
                    specifier.local.name.to_string(),
                ));
            }
        }
    }
    found
}

pub struct MapRows<'s> {
    pub spans: Vec<Span>,
    /// `sequence(rows)` whose positional rows hold form controls or filtered components.
    pub positional: Vec<Span>,
    /// `collection((item, index) => ...)` or `list(rows, (item, index) => ..., render)`
    /// deriving identity from the row position.
    pub indexed: Vec<Span>,
    scoping: &'s Scoping,
    sequences: Vec<String>,
    collections: Vec<String>,
    lists: Vec<String>,
}
impl<'s> MapRows<'s> {
    pub fn new(program: &Program<'_>, scoping: &'s Scoping, import_source: &str) -> Self {
        let names = imported(program, import_source, &["sequence", "collection", "list"]);
        let locals = |name: &str| {
            names
                .iter()
                .filter(|(imported, _)| imported == name)
                .map(|(_, local)| local.clone())
                .collect()
        };
        Self {
            spans: vec![],
            positional: vec![],
            indexed: vec![],
            scoping,
            sequences: locals("sequence"),
            collections: locals("collection"),
            lists: locals("list"),
        }
    }
    fn named(call: &CallExpression<'_>, names: &[String]) -> bool {
        matches!(call.callee.without_parentheses(), Expression::Identifier(id)
            if names.iter().any(|name| name == id.name.as_str()))
    }
}

impl<'a> Visit<'a> for MapRows<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if Self::named(call, &self.lists)
            && let Some(Expression::CallExpression(rows)) = call
                .arguments
                .first()
                .and_then(Argument::as_expression)
                .map(Expression::without_parentheses)
            && Self::named(rows, &self.sequences)
            && let Some(input) = rows.arguments.first().and_then(Argument::as_expression)
            && !static_rows(input)
            && let Some(callback) = call.arguments.get(1).and_then(Argument::as_expression)
            && (returns_row(callback, controls)
                || (derived_rows(input) && returns_row(callback, stateful)))
        {
            self.positional.push(rows.span);
        }
        if Self::named(call, &self.collections)
            && let Some(callback) = call.arguments.first().and_then(Argument::as_expression)
            && uses_index(callback, self.scoping)
        {
            self.indexed.push(call.span);
        }
        if Self::named(call, &self.lists)
            && call.arguments.len() == 3
            && let Some(identity) = call.arguments.get(1).and_then(Argument::as_expression)
            && uses_index(identity, self.scoping)
        {
            self.indexed.push(identity.span());
        }
        if let Some(member) = call.callee.without_parentheses().as_member_expression()
            && member
                .static_property_name()
                .is_some_and(|name| name == "map")
            && let Some(callback) = call.arguments.first().and_then(Argument::as_expression)
            && returns_row(callback, jsx_row)
        {
            self.spans.push(call.span);
        }
        walk::walk_call_expression(self, call);
    }
}

/// Fixed literal rows. Filtering, slicing, conditionals and spreads can shift identity.
fn static_rows(expression: &Expression<'_>) -> bool {
    match expression.without_parentheses() {
        Expression::ArrayExpression(array) => array.elements.iter().all(|element| {
            matches!(element, ArrayExpressionElement::Elision(_))
                || element.as_expression().is_some_and(literal)
        }),
        Expression::TSAsExpression(e) => static_rows(&e.expression),
        Expression::TSSatisfiesExpression(e) => static_rows(&e.expression),
        Expression::TSNonNullExpression(e) => static_rows(&e.expression),
        _ => false,
    }
}

/// A literal value, including arrays and objects built only from literals (e.g. `['id', 'Label']`).
fn literal(expression: &Expression<'_>) -> bool {
    match expression.without_parentheses() {
        Expression::StringLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::BigIntLiteral(_) => true,
        Expression::TemplateLiteral(template) => template.expressions.is_empty(),
        Expression::ArrayExpression(array) => array
            .elements
            .iter()
            .all(|element| element.as_expression().is_some_and(literal)),
        Expression::ObjectExpression(object) => object.properties.iter().all(|property| {
            matches!(property, ObjectPropertyKind::ObjectProperty(property)
                if !property.key.is_computed() && literal(&property.value))
        }),
        _ => false,
    }
}

/// Rows selected from a longer array: their positions shift whenever the selection changes.
fn derived_rows(expression: &Expression<'_>) -> bool {
    match expression.without_parentheses() {
        Expression::CallExpression(call) => call
            .callee
            .without_parentheses()
            .as_member_expression()
            .is_some_and(|member| {
                // A prefix keeps every remaining row at its position.
                let prefix = matches!(
                    call.arguments.first().and_then(Argument::as_expression),
                    Some(Expression::NumericLiteral(start)) if start.value == 0.0
                );
                match member.static_property_name().and_then(|name| name.as_str()) {
                    Some("filter" | "toSorted" | "toReversed" | "toSpliced") => true,
                    Some("slice") => !prefix,
                    _ => derived_rows(member.object()),
                }
            }),
        Expression::TSAsExpression(e) => derived_rows(&e.expression),
        Expression::TSSatisfiesExpression(e) => derived_rows(&e.expression),
        Expression::TSNonNullExpression(e) => derived_rows(&e.expression),
        _ => false,
    }
}

/// An identity callback reading its index parameter keys rows by position.
fn uses_index(callback: &Expression<'_>, scoping: &Scoping) -> bool {
    struct Reads<'s> {
        scoping: &'s Scoping,
        symbol: SymbolId,
        found: bool,
    }
    impl<'a> Visit<'a> for Reads<'_> {
        fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
            if id
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id())
                == Some(self.symbol)
            {
                self.found = true;
            }
        }
        // Position as the fallback (`row.id ?? i` / `row.id || i`) is a deliberate choice; `&&` is not.
        fn visit_logical_expression(&mut self, logical: &LogicalExpression<'a>) {
            self.visit_expression(&logical.left);
            if logical.operator == LogicalOperator::And {
                self.visit_expression(&logical.right);
            }
        }
    }
    let (parameter, mut reads) = match callback.without_parentheses() {
        Expression::ArrowFunctionExpression(function) => {
            let Some(BindingPattern::BindingIdentifier(id)) = function
                .params
                .items
                .get(1)
                .map(|parameter| &parameter.pattern)
            else {
                return false;
            };
            let Some(symbol) = id.symbol_id.get() else {
                return false;
            };
            let mut reads = Reads {
                scoping,
                symbol,
                found: false,
            };
            reads.visit_arrow_function_body(&function.body);
            return reads.found;
        }
        Expression::FunctionExpression(function) => {
            let Some(BindingPattern::BindingIdentifier(id)) = function
                .params
                .items
                .get(1)
                .map(|parameter| &parameter.pattern)
            else {
                return false;
            };
            let Some(symbol) = id.symbol_id.get() else {
                return false;
            };
            (
                function,
                Reads {
                    scoping,
                    symbol,
                    found: false,
                },
            )
        }
        _ => return false,
    };
    if let Some(body) = &parameter.body {
        reads.visit_function_body(body);
    }
    reads.found
}

fn jsx_row(expression: &Expression<'_>) -> bool {
    match expression.without_parentheses() {
        Expression::JSXElement(_) | Expression::JSXFragment(_) => true,
        Expression::ConditionalExpression(e) => jsx_row(&e.consequent) || jsx_row(&e.alternate),
        Expression::LogicalExpression(e) => jsx_row(&e.left) || jsx_row(&e.right),
        Expression::TSAsExpression(e) => jsx_row(&e.expression),
        Expression::TSSatisfiesExpression(e) => jsx_row(&e.expression),
        Expression::TSNonNullExpression(e) => jsx_row(&e.expression),
        _ => false,
    }
}

fn returns_row(callback: &Expression<'_>, stateful: fn(&Expression<'_>) -> bool) -> bool {
    let body = match callback.without_parentheses() {
        Expression::ArrowFunctionExpression(function) => {
            if let Some(expression) = function.get_expression() {
                return stateful(expression);
            }
            match function.get_function_body() {
                Some(body) => body,
                None => return false,
            }
        }
        Expression::FunctionExpression(function) => match function.body.as_deref() {
            Some(body) => body,
            None => return false,
        },
        _ => return false,
    };
    let mut returns = Returns {
        found: false,
        stateful,
    };
    returns.visit_function_body(body);
    returns.found
}

struct Returns {
    found: bool,
    stateful: fn(&Expression<'_>) -> bool,
}
impl<'a> Visit<'a> for Returns {
    fn visit_return_statement(&mut self, statement: &ReturnStatement<'a>) {
        if statement.argument.as_ref().is_some_and(self.stateful) {
            self.found = true;
        }
    }
    // Nested callbacks return their own values.
    fn visit_function(&mut self, _: &Function<'a>, _: oxc::syntax::scope::ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
}

fn stateful(expression: &Expression<'_>) -> bool {
    match expression.without_parentheses() {
        Expression::JSXElement(element) => element_stateful(element),
        Expression::JSXFragment(fragment) => children_stateful(&fragment.children),
        Expression::ConditionalExpression(conditional) => {
            stateful(&conditional.consequent) || stateful(&conditional.alternate)
        }
        Expression::LogicalExpression(logical) => {
            stateful(&logical.left) || stateful(&logical.right)
        }
        _ => false,
    }
}

/// Markup holding an editable form control. Disabled and read-only controls keep no draft.
fn controls(expression: &Expression<'_>) -> bool {
    match expression.without_parentheses() {
        Expression::JSXElement(element) => element_controls(element),
        Expression::JSXFragment(fragment) => children_controls(&fragment.children),
        Expression::ConditionalExpression(conditional) => {
            controls(&conditional.consequent) || controls(&conditional.alternate)
        }
        Expression::LogicalExpression(logical) => {
            controls(&logical.left) || controls(&logical.right)
        }
        _ => false,
    }
}

fn has_attribute(element: &JSXElement<'_>, names: &[&str]) -> bool {
    element.opening_element.attributes.iter().any(|attribute| {
        matches!(attribute, JSXAttributeItem::Attribute(attribute)
            if matches!(&attribute.name, JSXAttributeName::Identifier(name)
                if names.iter().any(|expected| name.name.eq_ignore_ascii_case(expected))))
    })
}

/// True only when an attribute is statically present and truthy (`disabled`, `disabled={true}`, `disabled="disabled"`).
/// Dynamic `disabled={expr}` and `disabled={false}` remain editable at runtime.
fn has_static_truthy_attribute(element: &JSXElement<'_>, names: &[&str]) -> bool {
    element.opening_element.attributes.iter().any(|attribute| {
        let JSXAttributeItem::Attribute(attribute) = attribute else {
            return false;
        };
        let JSXAttributeName::Identifier(name) = &attribute.name else {
            return false;
        };
        if !names
            .iter()
            .any(|expected| name.name.eq_ignore_ascii_case(expected))
        {
            return false;
        }
        match &attribute.value {
            None | Some(JSXAttributeValue::StringLiteral(_)) => true,
            Some(JSXAttributeValue::ExpressionContainer(container)) => {
                container.expression.as_expression().is_some_and(
                    |e| matches!(e.without_parentheses(), Expression::BooleanLiteral(b) if b.value),
                )
            }
            _ => false,
        }
    })
}

fn non_editable_input_type(element: &JSXElement<'_>) -> bool {
    element.opening_element.attributes.iter().any(|attribute| {
        let JSXAttributeItem::Attribute(attribute) = attribute else {
            return false;
        };
        let JSXAttributeName::Identifier(name) = &attribute.name else {
            return false;
        };
        if !name.name.eq_ignore_ascii_case("type") {
            return false;
        }
        let Some(value) = (match &attribute.value {
            Some(JSXAttributeValue::StringLiteral(s)) => s.value.as_str(),
            Some(JSXAttributeValue::ExpressionContainer(c)) => match c.expression.as_expression() {
                Some(Expression::StringLiteral(s)) => s.value.as_str(),
                _ => None,
            },
            _ => None,
        }) else {
            return false;
        };
        matches!(
            value.to_ascii_lowercase().as_str(),
            "hidden" | "button" | "submit" | "reset"
        )
    })
}

fn element_controls(element: &JSXElement<'_>) -> bool {
    if let JSXElementName::Identifier(name) = &element.opening_element.name
        && FORM_CONTROLS.contains(&name.name.as_str())
    {
        if name.name == "input" && non_editable_input_type(element) {
            return false;
        }
        return !has_static_truthy_attribute(element, &["disabled", "readonly"]);
    }
    has_attribute(element, &["contenteditable"]) || children_controls(&element.children)
}

fn children_controls(children: &[JSXChild<'_>]) -> bool {
    children.iter().any(|child| match child {
        JSXChild::Element(element) => element_controls(element),
        JSXChild::Fragment(fragment) => children_controls(&fragment.children),
        JSXChild::ExpressionContainer(container) => {
            container.expression.as_expression().is_some_and(controls)
        }
        _ => false,
    })
}

fn element_stateful(element: &JSXElement<'_>) -> bool {
    let opening = &element.opening_element;
    match &opening.name {
        JSXElementName::IdentifierReference(_) | JSXElementName::MemberExpression(_) => {
            return true;
        }
        JSXElementName::Identifier(name) if FORM_CONTROLS.contains(&name.name.as_str()) => {
            return true;
        }
        _ => {}
    }
    // An element with a DOM binding owns a resource, and an editable element owns a draft.
    let editable = opening.attributes.iter().any(|attribute| {
        matches!(attribute, JSXAttributeItem::Attribute(attribute)
            if matches!(&attribute.name, JSXAttributeName::Identifier(name)
                if name.name.eq_ignore_ascii_case("contenteditable") || name.name.as_str() == "use"))
    });
    editable || children_stateful(&element.children)
}

fn children_stateful(children: &[JSXChild<'_>]) -> bool {
    children.iter().any(|child| match child {
        JSXChild::Element(element) => element_stateful(element),
        JSXChild::Fragment(fragment) => children_stateful(&fragment.children),
        JSXChild::ExpressionContainer(container) => {
            container.expression.as_expression().is_some_and(stateful)
        }
        _ => false,
    })
}

/// `domMount(fn)` / `domBinding(data, fn)` use `fn` as the binding identity. An inline
/// function created during render is new on every update, so the DOM resource is torn
/// down and acquired again each time.
pub struct InlineBindings<'s> {
    pub spans: Vec<Span>,
    pub sources_inline: Vec<Span>,
    /// `domBinding(data, setup)` whose setup reads its data once and returns no `update`.
    pub stale_reads: Vec<Span>,
    scoping: &'s Scoping,
    /// Local function variables declared inside a render scope (`const setup = (el) => ...`).
    local_functions: HashSet<SymbolId>,
    /// Module-level setups that read `input()` while acquiring and keep no `update`.
    once_readers: Vec<String>,
    /// Bindings spread into `{ ...domBinding(data, setup), identity }`: a new identity acquires
    /// again, so reading the data once is intended.
    keyed: Vec<Span>,
    views: Vec<String>,
    observers: Vec<String>,
    lists: Vec<String>,
    mounts: Vec<String>,
    bindings: Vec<String>,
    /// Constructors whose result must outlive a render: sources, collections, and views/components.
    sources: Vec<String>,
    depth: usize,
}
impl<'s> InlineBindings<'s> {
    pub fn new(program: &Program<'_>, scoping: &'s Scoping, import_source: &str) -> Self {
        let mut found = Self {
            spans: vec![],
            sources_inline: vec![],
            stale_reads: vec![],
            scoping,
            local_functions: HashSet::new(),
            once_readers: once_readers(program),
            keyed: vec![],
            views: vec![],
            observers: vec![],
            lists: vec![],
            mounts: vec![],
            bindings: vec![],
            sources: vec![],
            depth: 0,
        };
        for statement in &program.body {
            let Statement::ImportDeclaration(import) = statement else {
                continue;
            };
            let Some(source) = import.source.value.as_str() else {
                continue;
            };
            if source != import_source && !source.starts_with(&format!("{import_source}/")) {
                continue;
            }
            for specifier in import.specifiers.iter().flatten() {
                let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier else {
                    continue;
                };
                let local = specifier.local.name.to_string();
                match specifier.imported.name().as_str() {
                    "view" => {
                        found.views.push(local.clone());
                        found.sources.push(local);
                    }
                    "observe" => found.observers.push(local),
                    "list" => found.lists.push(local),
                    "domMount" => found.mounts.push(local),
                    "domBinding" => found.bindings.push(local),
                    "mapSource" | "projectionSource" | "memoProjection" | "clock"
                    | "collection" | "component" | "controllerView" | "memoView" | "lazyView"
                    | "errorBoundary" => found.sources.push(local),
                    _ => {}
                }
            }
        }
        found
    }
    fn callee<'n>(call: &'n CallExpression<'_>) -> Option<&'n str> {
        match call.callee.without_parentheses() {
            Expression::Identifier(id) => Some(id.name.as_str()),
            _ => None,
        }
    }
    fn is_unstable_setup(&self, argument: Option<&Argument<'_>>) -> bool {
        if inline_function(argument) {
            return true;
        }
        if let Some(Expression::Identifier(id)) = argument
            .and_then(Argument::as_expression)
            .map(Expression::without_parentheses)
            && let Some(sym) = id
                .reference_id
                .get()
                .and_then(|r| self.scoping.get_reference(r).symbol_id())
        {
            return self.local_functions.contains(&sym);
        }
        false
    }
}
fn inline_function(argument: Option<&Argument<'_>>) -> bool {
    matches!(
        argument
            .and_then(Argument::as_expression)
            .map(Expression::without_parentheses),
        Some(Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_))
    )
}
fn explicit_identity(call: &CallExpression<'_>) -> bool {
    matches!(call.arguments.get(2).and_then(Argument::as_expression), Some(Expression::ObjectExpression(options))
        if options.find_property("identity").is_some())
}

impl<'a> Visit<'a> for InlineBindings<'_> {
    fn visit_variable_declarator(&mut self, declarator: &VariableDeclarator<'a>) {
        if self.depth > 0
            && let BindingPattern::BindingIdentifier(id) = &declarator.id
            && let Some(sym) = id.symbol_id.get()
            && declarator.init.as_ref().is_some_and(|e| {
                matches!(
                    e.without_parentheses(),
                    Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
                )
            })
        {
            self.local_functions.insert(sym);
        }
        walk::walk_variable_declarator(self, declarator);
    }
    fn visit_function(&mut self, func: &Function<'a>, flags: oxc::syntax::scope::ScopeFlags) {
        if self.depth > 0
            && let Some(id) = &func.id
            && let Some(sym) = id.symbol_id.get()
        {
            self.local_functions.insert(sym);
        }
        walk::walk_function(self, func, flags);
    }
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let name = Self::callee(call);
        if name.is_some_and(|name| self.bindings.iter().any(|b| b == name))
            && let Some(Expression::Identifier(setup)) = call
                .arguments
                .get(1)
                .and_then(Argument::as_expression)
                .map(Expression::without_parentheses)
            && self.once_readers.iter().any(|r| r == setup.name.as_str())
            && !self.keyed.contains(&call.span)
            && !explicit_identity(call)
        {
            self.stale_reads.push(call.span);
        }
        let is_view = name.is_some_and(|name| self.views.iter().any(|v| v == name));
        let is_render_combinator = name.is_some_and(|name| {
            self.observers.iter().any(|o| o == name) || self.lists.iter().any(|l| l == name)
        });
        if self.depth > 0
            && let Some(name) = name
        {
            let argument = if self.mounts.iter().any(|m| m == name) {
                Some(call.arguments.first())
            } else if self.bindings.iter().any(|b| b == name) {
                Some(call.arguments.get(1))
            } else {
                None
            };
            if argument.is_some_and(|arg| self.is_unstable_setup(arg))
                && !explicit_identity(call)
                && !self.keyed.contains(&call.span)
            {
                self.spans.push(call.span);
            }
            // A source, collection, view or component built during render is new on every
            // update: its subscription, cache or state never carries over.
            if self.sources.iter().any(|s| s == name) {
                self.sources_inline.push(call.span);
            }
        }
        if is_view {
            self.depth += 1;
            walk::walk_call_expression(self, call);
            self.depth -= 1;
        } else if is_render_combinator {
            // Arg 0 (`source` / `rows`) is evaluated in the enclosing context; render/select
            // callbacks (args 1..) execute on every update.
            self.visit_expression(&call.callee);
            if let Some(first) = call.arguments.first() {
                self.visit_argument(first);
            }
            self.depth += 1;
            for arg in call.arguments.iter().skip(1) {
                self.visit_argument(arg);
            }
            self.depth -= 1;
        } else {
            walk::walk_call_expression(self, call);
        }
    }
    fn visit_object_expression(&mut self, object: &ObjectExpression<'a>) {
        if object.find_property("identity").is_some() {
            for property in &object.properties {
                if let ObjectPropertyKind::SpreadProperty(spread) = property
                    && let Expression::CallExpression(call) = spread.argument.without_parentheses()
                {
                    self.keyed.push(call.span);
                }
            }
        }
        walk::walk_object_expression(self, object);
    }
    fn visit_jsx_attribute(&mut self, attribute: &JSXAttribute<'a>) {
        // Attribute expressions are evaluated on every render, even outside view(...).
        self.depth += 1;
        walk::walk_jsx_attribute(self, attribute);
        self.depth -= 1;
    }
}

/// Resolve same-module factories used directly by an element's `use` attribute.
/// Follow the returned binding only: a module-level binding or an explicit identity is stable.
pub fn factory_bindings<'a>(
    program: &'a Program<'a>,
    index: &crate::analysis::Index<'a, '_>,
    import_source: &str,
) -> Vec<Span> {
    struct Factories<'a, 's, 'i> {
        index: &'i crate::analysis::Index<'a, 's>,
        import_source: &'i str,
        spans: Vec<Span>,
    }
    fn returned<'a>(body: &'a FunctionBody<'a>) -> Option<&'a Expression<'a>> {
        match body.statements.last()? {
            Statement::ReturnStatement(statement) => statement.argument.as_ref(),
            _ => None,
        }
    }
    impl<'a> Factories<'a, '_, '_> {
        fn unstable(&self, expression: &Expression<'a>) -> Option<()> {
            let Expression::CallExpression(factory) = expression.without_parentheses() else {
                return None;
            };
            let Expression::Identifier(id) = factory.callee.without_parentheses() else {
                return None;
            };
            let symbol = self.index.symbol(id)?;
            if self.index.scoping.symbol_is_mutated(symbol) {
                return None;
            }
            let result = if let Some(function) = self.index.functions.get(&symbol) {
                returned(function.body.as_ref()?)?
            } else {
                match self.index.initializers.get(&symbol)?.without_parentheses() {
                    Expression::ArrowFunctionExpression(f) => match &f.body {
                        ArrowFunctionBody::FunctionBody(body) => returned(body)?,
                        expr => expr.as_expression()?,
                    },
                    Expression::FunctionExpression(f) => returned(f.body.as_ref()?)?,
                    _ => return None,
                }
            };
            let Expression::CallExpression(binding) = result.without_parentheses() else {
                return None;
            };
            let Expression::Identifier(id) = binding.callee.without_parentheses() else {
                return None;
            };
            let (module, path) = self.index.imports.get(&self.index.symbol(id)?)?;
            if module != self.import_source {
                return None;
            }
            let slot = match path.first()?.as_str() {
                "domBinding" if !explicit_identity(binding) => 1,
                "domMount" => 0,
                _ => return None,
            };
            inline_function(binding.arguments.get(slot)).then_some(())
        }
    }
    impl<'a> Visit<'a> for Factories<'a, '_, '_> {
        fn visit_jsx_attribute(&mut self, attr: &JSXAttribute<'a>) {
            if matches!(&attr.name, JSXAttributeName::Identifier(name) if name.name == "use")
                && let Some(JSXAttributeValue::ExpressionContainer(value)) = &attr.value
                && let Some(expr) = value.expression.as_expression()
                && self.unstable(expr).is_some()
            {
                self.spans.push(expr.span());
            }
            walk::walk_jsx_attribute(self, attr);
        }
    }
    let mut factories = Factories {
        index,
        import_source,
        spans: vec![],
    };
    factories.visit_program(program);
    factories.spans
}

/// Module-level functions used as `domBinding` setups that call their `input` parameter while
/// acquiring and return no object with `update`: later data never reaches the element. A setup
/// that reads `input()` inside an event handler or in `update` sees current data and is fine.
fn once_readers(program: &Program<'_>) -> Vec<String> {
    let mut found = vec![];
    for statement in &program.body {
        let declaration = match statement {
            Statement::ExportDeclaration(export) => Some(&export.declaration),
            other => other.as_declaration(),
        };
        match declaration {
            Some(Declaration::FunctionDeclaration(function)) => {
                if let (Some(id), Some(body)) = (&function.id, &function.body)
                    && let Some(input) = input_parameter(&function.params)
                    && reads_once(&body.statements, None, &input)
                {
                    found.push(id.name.to_string());
                }
            }
            Some(Declaration::VariableDeclaration(variables)) => {
                for declarator in &variables.declarations {
                    let (BindingPattern::BindingIdentifier(id), Some(init)) =
                        (&declarator.id, &declarator.init)
                    else {
                        continue;
                    };
                    let stale = match init.without_parentheses() {
                        Expression::ArrowFunctionExpression(arrow) => {
                            input_parameter(&arrow.params).is_some_and(|input| match &arrow.body {
                                ArrowFunctionBody::FunctionBody(body) => {
                                    reads_once(&body.statements, None, &input)
                                }
                                body => body.as_expression().is_some_and(|expression| {
                                    reads_once(&[], Some(expression), &input)
                                }),
                            })
                        }
                        Expression::FunctionExpression(function) => {
                            function.body.as_ref().is_some_and(|body| {
                                input_parameter(&function.params)
                                    .is_some_and(|input| reads_once(&body.statements, None, &input))
                            })
                        }
                        _ => false,
                    };
                    if stale {
                        found.push(id.name.to_string());
                    }
                }
            }
            _ => {}
        }
    }
    found
}

fn input_parameter(params: &FormalParameters<'_>) -> Option<String> {
    match &params.items.get(1)?.pattern {
        BindingPattern::BindingIdentifier(id) => Some(id.name.to_string()),
        _ => None,
    }
}

/// True when the body calls `input()` outside nested functions and every result it returns is
/// known to lack `update`: nothing, a cleanup function, or an object literal without `update`.
fn reads_once(
    statements: &[Statement<'_>],
    expression_body: Option<&Expression<'_>>,
    input: &str,
) -> bool {
    let mut scan = SetupScan {
        input,
        reads: false,
        unknown_result: false,
        returns: 0,
    };
    if let Some(expression) = expression_body {
        scan.visit_expression(expression);
        scan.result(Some(expression));
    } else {
        for statement in statements {
            scan.visit_statement(statement);
        }
    }
    scan.reads && !scan.unknown_result
}

struct SetupScan<'s> {
    input: &'s str,
    reads: bool,
    unknown_result: bool,
    returns: usize,
}
fn is_effect_expr(expr: &Expression<'_>) -> bool {
    let mut cur = expr.without_parentheses();
    loop {
        match cur {
            Expression::CallExpression(call) => {
                if let Some(member) = call.callee.without_parentheses().as_member_expression() {
                    if member.static_property_name().is_some_and(|n| n == "pipe") {
                        cur = member.object().without_parentheses();
                        continue;
                    }
                    return matches!(
                        member.object().without_parentheses(),
                        Expression::Identifier(id) if id.name == "Effect"
                    );
                }
                return false;
            }
            _ => return false,
        }
    }
}
impl SetupScan<'_> {
    fn result(&mut self, value: Option<&Expression<'_>>) {
        self.returns += 1;
        match value.map(Expression::without_parentheses) {
            None
            | Some(Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)) => {}
            Some(Expression::ObjectExpression(object)) => {
                let has_update = object.find_property("update").is_some()
                    || object.properties.iter().any(ObjectPropertyKind::is_spread);
                if has_update {
                    self.unknown_result = true;
                }
            }
            // An Effect-based binding never runs `update` on data changes (mount.ts skips fibers).
            Some(expr) if is_effect_expr(expr) => {}
            // A variable or other call may carry `update`.
            Some(_) => self.unknown_result = true,
        }
    }
}
impl<'a> Visit<'a> for SetupScan<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Expression::Identifier(id) = call.callee.without_parentheses()
            && id.name == self.input
        {
            self.reads = true;
        }
        // `Effect.sync(() => input())` / `Effect.gen(function* () { input() })` runs once at acquire.
        if let Some(member) = call.callee.without_parentheses().as_member_expression()
            && matches!(
                member.object().without_parentheses(),
                Expression::Identifier(id) if id.name == "Effect"
            )
            && member
                .static_property_name()
                .and_then(|n| n.as_str())
                .is_some_and(|n| matches!(n, "sync" | "gen" | "suspend" | "try"))
            && let Some(arg) = call.arguments.first().and_then(Argument::as_expression)
        {
            match arg.without_parentheses() {
                Expression::ArrowFunctionExpression(arrow) => match &arrow.body {
                    ArrowFunctionBody::FunctionBody(body) => {
                        for stmt in &body.statements {
                            self.visit_statement(stmt);
                        }
                    }
                    body => {
                        if let Some(expr) = body.as_expression() {
                            self.visit_expression(expr);
                        }
                    }
                },
                Expression::FunctionExpression(func) => {
                    if let Some(body) = &func.body {
                        for stmt in &body.statements {
                            self.visit_statement(stmt);
                        }
                    }
                }
                _ => {}
            }
            return;
        }
        walk::walk_call_expression(self, call);
    }
    fn visit_return_statement(&mut self, statement: &ReturnStatement<'a>) {
        if let Some(argument) = &statement.argument {
            self.visit_expression(argument);
        }
        self.result(statement.argument.as_ref());
    }
    // Reads inside handlers or `update` see current data; returns there are not the setup's.
    fn visit_function(&mut self, _: &Function<'a>, _: oxc::syntax::scope::ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
}
