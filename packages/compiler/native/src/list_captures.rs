//! Captured values of inline callbacks and literals: `list(...)` and `observe(...)` render callbacks and function,
//! object and array props of views.
//!
//! An inline callback is a new function on every render, so the renderer cannot tell by
//! identity whether it would behave differently. Views are pure functions of immutable
//! snapshots: a callback does the same thing as long as every outer value it reads is the
//! same. The compiler records those values next to the callback: the renderer reruns unchanged
//! rows only when one of them differs, and treats a function prop as unchanged while they are
//! the same. A callback this analysis cannot describe is left alone and keeps being compared
//! by identity.
use oxc::{
    ast::ast::*,
    ast_visit::{Visit, walk},
    semantic::{Scoping, Semantic},
    span::{GetSpan, Span},
    syntax::symbol::SymbolId,
};

use std::collections::{HashMap, HashSet};

/// A captured binding and the static member path read from it.
type Path = (String, Vec<String>);

#[derive(PartialEq, Clone)]
enum RowAccess {
    Item,
    Field(String),
}

#[derive(PartialEq, Clone)]
enum Compared {
    Eq(RowAccess),
    Record(RowAccess),
    Set(RowAccess),
}

struct Captures<'s> {
    scoping: &'s Scoping,
    callback: Span,
    call_start: u32,
    row: Option<SymbolId>,
    /// Destructured top-level row fields (`({ id, name }) => ...`): symbol -> field name.
    row_fields: HashMap<SymbolId, String>,
    observation_binding: Option<&'s dyn Fn(SymbolId) -> bool>,
    in_handler: bool,
    // Every use must compare/lookup the same item or field consistently.
    paths: Vec<(Path, Option<Compared>)>,
    unknown: bool,
}
impl Captures<'_> {
    fn record(
        &mut self,
        id: &IdentifierReference<'_>,
        members: Vec<String>,
        field: Option<Compared>,
    ) {
        if matches!(id.name.as_str(), "arguments" | "eval") {
            self.unknown = true;
            return;
        }
        // An unresolved name is a global.
        let Some(symbol) = id
            .reference_id
            .get()
            .and_then(|id| self.scoping.get_reference(id).symbol_id())
        else {
            return;
        };
        let declared = self.scoping.symbol_span(symbol);
        if self.callback.contains_inclusive(declared) {
            return;
        }
        let mutated = self.scoping.symbol_is_mutated(symbol);
        if self.scoping.symbol_scope_id(symbol) == self.scoping.root_scope_id() {
            // Module bindings are constant across renders unless something reassigns them.
            if !mutated {
                return;
            }
        } else if mutated
            || (declared.start >= self.call_start
                && !self.scoping.symbol_flags(symbol).is_function())
        {
            // A reassigned local has no single value to compare, and a binding declared after
            // the call cannot be read where the call is evaluated.
            self.unknown = true;
            return;
        }
        // Observe captures immutable bindings only. Even a guarded getter must not run
        // while constructing an inactive region or attaching a click handler.
        if let Some(available) = self.observation_binding
            && (mutated || !available(symbol))
        {
            self.unknown = true;
            return;
        }
        let path = (
            id.name.to_string(),
            if self.observation_binding.is_some() {
                vec![]
            } else {
                members
            },
        );
        if let Some((_, previous)) = self.paths.iter_mut().find(|(p, _)| p == &path) {
            if *previous != field {
                *previous = None;
            }
        } else {
            self.paths.push((path, field));
        }
    }
    // Only the callback parameter itself (or a top-level destructured field of it) can identify the row.
    fn row_access(&self, item: &Expression<'_>) -> Option<RowAccess> {
        match item.without_parentheses() {
            Expression::Identifier(id) => {
                let sym = id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                if self.row == Some(sym) {
                    return Some(RowAccess::Item);
                }
                self.row_fields.get(&sym).cloned().map(RowAccess::Field)
            }
            Expression::StaticMemberExpression(field) => {
                let row = self.row?;
                let Expression::Identifier(id) = &field.object else {
                    return None;
                };
                let sym = id
                    .reference_id
                    .get()
                    .and_then(|r| self.scoping.get_reference(r).symbol_id())?;
                (sym == row).then(|| RowAccess::Field(field.property.name.to_string()))
            }
            _ => None,
        }
    }
    fn outer_path<'b, 'a>(
        outer: &'b Expression<'a>,
    ) -> Option<(&'b IdentifierReference<'a>, Vec<String>)> {
        match outer.without_parentheses() {
            Expression::Identifier(id) => Some((id.as_ref(), vec![])),
            Expression::StaticMemberExpression(member) => Self::chain(member),
            Expression::ChainExpression(chain) => {
                let ChainElement::StaticMemberExpression(member) = &chain.expression else {
                    return None;
                };
                Self::chain(member)
            }
            _ => None,
        }
    }
    fn comparison(&mut self, item: &Expression<'_>, outer: &Expression<'_>) -> bool {
        let Some(access) = self.row_access(item) else {
            return false;
        };
        let Some((id, members)) = Self::outer_path(outer) else {
            return false;
        };
        self.record(id, members, Some(Compared::Eq(access)));
        true
    }
    /// `a.b.c` or `a?.b.c` as its base binding and member names, when every step is a static member.
    fn chain<'b, 'a>(
        member: &'b StaticMemberExpression<'a>,
    ) -> Option<(&'b IdentifierReference<'a>, Vec<String>)> {
        let mut members = vec![member.property.name.to_string()];
        let mut object = &member.object;
        loop {
            match object.without_parentheses() {
                Expression::StaticMemberExpression(inner) => {
                    members.push(inner.property.name.to_string());
                    object = &inner.object;
                }
                Expression::ChainExpression(chain) => {
                    let ChainElement::StaticMemberExpression(inner) = &chain.expression else {
                        return None;
                    };
                    members.push(inner.property.name.to_string());
                    object = &inner.object;
                }
                Expression::Identifier(id) => {
                    members.reverse();
                    return Some((id, members));
                }
                _ => return None,
            }
        }
    }
    /// A called member reads its receiver: `rows.filter(...)` depends on `rows`, not on the
    /// `filter` function. Returns whether the callee was handled.
    fn callee(&mut self, callee: &Expression<'_>) -> bool {
        // An observation can also consult an opaque resource. A stable receiver does
        // not imply a stable return value, even when the observed snapshot is unchanged.
        let callee = callee.get_inner_expression();
        if self.observation_binding.is_some()
            && !self.in_handler
            && (callee.as_member_expression().is_some()
                || matches!(callee, Expression::ChainExpression(_)))
        {
            self.unknown = true;
            return true;
        }
        if let Expression::StaticMemberExpression(member) = callee
            && let Some((id, mut members)) = Self::chain(member)
        {
            members.pop();
            self.record(id, members, None);
            return true;
        }
        false
    }
}
impl Captures<'_> {
    /// Return the ordinary dependencies plus an optional row comparison hint.
    fn values(&self) -> (Vec<String>, Vec<(usize, &Compared)>) {
        let mut values = vec![];
        let mut selection = vec![];
        for ((name, members), field) in &self.paths {
            // A shorter path already covers all reads below it.
            if self.paths.iter().any(|((other, prefix), _)| {
                other == name && prefix.len() < members.len() && members.starts_with(prefix)
            }) {
                continue;
            }
            // Reading selected.label as well as comparing selected invalidates every row.
            if let Some(field) = field
                && !self.paths.iter().any(|((other, path), _)| {
                    other == name && path.len() > members.len() && path.starts_with(members)
                })
            {
                // Capture zero is the callback site.
                selection.push((values.len() + 1, field));
            }
            // Guarded property reads must not throw before the callback runs.
            values.push(
                std::iter::once(name.clone())
                    .chain(members.iter().cloned())
                    .collect::<Vec<_>>()
                    .join("?."),
            );
        }
        (values, selection)
    }
}
impl<'a> Visit<'a> for Captures<'_> {
    fn visit_jsx_opening_element(&mut self, element: &JSXOpeningElement<'a>) {
        if self.observation_binding.is_none()
            || self.in_handler
            || !matches!(element.name, JSXElementName::Identifier(_))
        {
            walk::walk_jsx_opening_element(self, element);
            return;
        }
        // Inline DOM handlers run at dispatch. Capture their bindings, but do not
        // mistake method calls inside the handler for reads during render.
        for item in &element.attributes {
            if let JSXAttributeItem::Attribute(attr) = item
                && let JSXAttributeName::Identifier(name) = &attr.name
                && matches!(name.name.as_bytes(), [b'o', b'n', b'A'..=b'Z', ..])
                && let Some(JSXAttributeValue::ExpressionContainer(container)) = &attr.value
                && matches!(
                    container.expression.as_expression(),
                    Some(Expression::ArrowFunctionExpression(_))
                )
            {
                self.in_handler = true;
            }
            self.visit_jsx_attribute_item(item);
            self.in_handler = false;
        }
    }
    fn visit_binary_expression(&mut self, expr: &BinaryExpression<'a>) {
        if (self.row.is_some() || !self.row_fields.is_empty())
            && matches!(
                expr.operator,
                BinaryOperator::StrictEquality | BinaryOperator::StrictInequality
            )
            && (self.comparison(&expr.left, &expr.right)
                || self.comparison(&expr.right, &expr.left))
        {
            return;
        }
        walk::walk_binary_expression(self, expr);
    }
    fn visit_computed_member_expression(&mut self, member: &ComputedMemberExpression<'a>) {
        // Per-row record lookup: `model.saving[row.id]` / `saving[id]` -> `['record', slot, field]`.
        if (self.row.is_some() || !self.row_fields.is_empty())
            && let Some(access) = self.row_access(&member.expression)
            && let Some((id, members)) = Self::outer_path(&member.object)
        {
            self.record(id, members, Some(Compared::Record(access)));
            return;
        }
        walk::walk_computed_member_expression(self, member);
    }
    fn visit_ts_type(&mut self, _: &TSType<'a>) {}
    fn visit_this_expression(&mut self, _: &ThisExpression) {
        self.unknown = true;
    }
    fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
        self.record(id, vec![], None);
    }
    fn visit_static_member_expression(&mut self, member: &StaticMemberExpression<'a>) {
        match Self::chain(member) {
            Some((id, members)) => self.record(id, members, None),
            None => walk::walk_static_member_expression(self, member),
        }
    }
    fn visit_chain_expression(&mut self, chain: &ChainExpression<'a>) {
        match &chain.expression {
            ChainElement::StaticMemberExpression(member) => {
                if let Some((id, members)) = Self::chain(member) {
                    self.record(id, members, None);
                    return;
                }
            }
            ChainElement::ComputedMemberExpression(member) => {
                if (self.row.is_some() || !self.row_fields.is_empty())
                    && let Some(access) = self.row_access(&member.expression)
                    && let Some((id, members)) = Self::outer_path(&member.object)
                {
                    self.record(id, members, Some(Compared::Record(access)));
                    return;
                }
            }
            _ => {}
        }
        walk::walk_chain_expression(self, chain);
    }
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        // A zero-argument getter may read independent state through its closure.
        if self.observation_binding.is_some() && !self.in_handler && call.arguments.is_empty() {
            self.unknown = true;
            return;
        }
        // Per-row Set membership: `model.selected.has(row.id)` -> `['set', slot, field]`.
        if (self.row.is_some() || !self.row_fields.is_empty())
            && call.arguments.len() == 1
            && let Some(arg) = call.arguments[0].as_expression()
            && let Some(access) = self.row_access(arg)
            && let Expression::StaticMemberExpression(member) = call.callee.get_inner_expression()
            && member.property.name == "has"
            && let Some((id, members)) = Self::outer_path(&member.object)
        {
            self.record(id, members, Some(Compared::Set(access)));
            return;
        }
        if self.callee(&call.callee) {
            for argument in &call.arguments {
                self.visit_argument(argument);
            }
        } else {
            walk::walk_call_expression(self, call);
        }
    }
    fn visit_tagged_template_expression(&mut self, tagged: &TaggedTemplateExpression<'a>) {
        if self.callee(&tagged.tag) {
            self.visit_template_literal(&tagged.quasi);
        } else {
            walk::walk_tagged_template_expression(self, tagged);
        }
    }
}

struct NamedGetter {
    end: u32,
    name: String,
    values: Vec<String>,
}

struct NamedGetters<'s> {
    factories: Vec<SymbolId>,
    snapshots: HashSet<SymbolId>,
    scoping: &'s Scoping,
    getters: HashMap<SymbolId, NamedGetter>,
}
impl<'a> Visit<'a> for NamedGetters<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Expression::Identifier(id) = &call.callee
            && let Some(symbol) = id
                .reference_id
                .get()
                .and_then(|id| self.scoping.get_reference(id).symbol_id())
            && self.factories.contains(&symbol)
            && let Some(Argument::ArrowFunctionExpression(callback)) = call.arguments.last()
            && let Some(parameter) = callback.params.items.first()
            && let BindingPattern::BindingIdentifier(binding) = &parameter.pattern
            && let Some(symbol) = binding.symbol_id.get()
        {
            self.snapshots.insert(symbol);
        }
        walk::walk_call_expression(self, call);
    }
    fn visit_statement(&mut self, statement: &Statement<'a>) {
        walk::walk_statement(self, statement);
        // Only standalone declarations: never insert a statement into a for initializer.
        let Statement::VariableDeclaration(declaration) = statement else {
            return;
        };
        if declaration.kind != VariableDeclarationKind::Const || declaration.declarations.len() != 1
        {
            return;
        }
        let declaration_item = &declaration.declarations[0];
        let BindingPattern::BindingIdentifier(binding) = &declaration_item.id else {
            return;
        };
        let Some(symbol) = binding.symbol_id.get() else {
            return;
        };
        if self.scoping.symbol_scope_id(symbol) == self.scoping.root_scope_id()
            || self.scoping.symbol_is_mutated(symbol)
        {
            return;
        }
        let Some(Expression::ArrowFunctionExpression(callback)) = declaration_item.init.as_ref()
        else {
            return;
        };
        if callback.r#async || !callback.params.items.is_empty() || callback.params.rest.is_some() {
            return;
        }
        let Some(body) = callback.body.as_expression() else {
            return;
        };
        // Direct reads only. Calls, computed access, recursion, mutation and receiver-sensitive
        // helpers keep their ordinary identity semantics. No getter is invoked to compare it.
        let input = match body.get_inner_expression() {
            Expression::Identifier(id) => Some(id.as_ref()),
            Expression::StaticMemberExpression(member) => Captures::chain(member).map(|(id, _)| id),
            _ => None,
        };
        let Some(input) = input else {
            return;
        };
        let Some(input_symbol) = input
            .reference_id
            .get()
            .and_then(|id| self.scoping.get_reference(id).symbol_id())
        else {
            return;
        };
        if !self.snapshots.contains(&input_symbol)
            || input_symbol == symbol
            || self.scoping.symbol_is_mutated(input_symbol)
        {
            return;
        }
        let mut captures = Captures {
            scoping: self.scoping,
            callback: callback.span,
            call_start: declaration.span.start,
            row: None,
            row_fields: HashMap::new(),
            observation_binding: None,
            in_handler: false,
            paths: vec![],
            unknown: false,
        };
        captures.visit_arrow_function_expression(callback);
        if !captures.unknown {
            self.getters.insert(
                symbol,
                NamedGetter {
                    end: declaration.span.end,
                    name: binding.name.to_string(),
                    // Capture the immutable receiver, not its properties: attaching metadata must
                    // not invoke an accessor or evaluate a guarded property read early.
                    values: vec![input.name.to_string()],
                },
            );
        }
    }
}

struct Lists<'s, 'a> {
    source: &'s str,
    semantic: &'s Semantic<'a>,
    observations: Vec<SymbolId>,
    named: HashMap<SymbolId, NamedGetter>,
    scoping: &'s Scoping,
    lists: Vec<SymbolId>,
    /// Where to append the captured values, and their source text.
    insertions: Vec<(Span, String)>,
    /// Hoisted declarations identifying each function-prop site.
    sites: Vec<String>,
    /// Hoisted pure inline key functions for 3-arg `list(rows, key, render)`.
    key_hoists: Vec<String>,
    prefix: &'s str,
    runtime: &'s str,
}
/// Returns true when an inline `list(rows, key, render)` identity arrow is provably pure
/// (depends only on its parameters via property reads, literals, template literals, `??`, or `String(...)`).
fn pure_key_expr(expr: &Expression<'_>, scoping: &Scoping, params: &[SymbolId]) -> bool {
    match expr.without_parentheses() {
        Expression::Identifier(id) => id
            .reference_id
            .get()
            .and_then(|r| scoping.get_reference(r).symbol_id())
            .is_some_and(|sym| params.contains(&sym)),
        Expression::StringLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_) => true,
        Expression::StaticMemberExpression(m) => pure_key_expr(&m.object, scoping, params),
        Expression::ChainExpression(c) => match &c.expression {
            ChainElement::StaticMemberExpression(m) => pure_key_expr(&m.object, scoping, params),
            _ => false,
        },
        Expression::LogicalExpression(l) => {
            pure_key_expr(&l.left, scoping, params) && pure_key_expr(&l.right, scoping, params)
        }
        Expression::BinaryExpression(b) => {
            pure_key_expr(&b.left, scoping, params) && pure_key_expr(&b.right, scoping, params)
        }
        Expression::ConditionalExpression(c) => {
            pure_key_expr(&c.test, scoping, params)
                && pure_key_expr(&c.consequent, scoping, params)
                && pure_key_expr(&c.alternate, scoping, params)
        }
        Expression::TemplateLiteral(t) => t
            .expressions
            .iter()
            .all(|e| pure_key_expr(e, scoping, params)),
        Expression::CallExpression(call) => {
            matches!(&call.callee, Expression::Identifier(id) if id.name == "String"
                && id.reference_id.get().and_then(|r| scoping.get_reference(r).symbol_id()).is_none())
                && call.arguments.len() == 1
                && call.arguments[0]
                    .as_expression()
                    .is_some_and(|arg| pure_key_expr(arg, scoping, params))
        }
        _ => false,
    }
}

/// Collect parameter symbols from a simple identifier or flat object destructuring pattern.
fn collect_key_param_syms(pattern: &BindingPattern<'_>, syms: &mut Vec<SymbolId>) -> bool {
    match pattern {
        BindingPattern::BindingIdentifier(b) => {
            if let Some(sym) = b.symbol_id.get() {
                syms.push(sym);
                true
            } else {
                false
            }
        }
        BindingPattern::ObjectPattern(obj) => {
            if obj.rest.is_some() {
                return false;
            }
            for prop in &obj.properties {
                if prop.key.is_computed() {
                    return false;
                }
                if !collect_key_param_syms(&prop.value, syms) {
                    return false;
                }
            }
            true
        }
        _ => false,
    }
}

/// A direct inline key already supplies the value compared by the render callback.
/// Supports both `(row) => row.id` and `({ id }) => id`.
fn inline_key(call: &CallExpression<'_>, field: &str) -> bool {
    if call.arguments.len() != 3 {
        return false;
    }
    let Argument::ArrowFunctionExpression(key) = &call.arguments[1] else {
        return false;
    };
    let Some(param) = key.params.items.first() else {
        return false;
    };
    if key.r#async || param.initializer.is_some() || key.params.items.len() != 1 {
        return false;
    }
    match &param.pattern {
        BindingPattern::BindingIdentifier(binding) => {
            matches!(key.body.as_expression(), Some(Expression::StaticMemberExpression(member))
                if member.property.name == field
                    && matches!(&member.object, Expression::Identifier(id) if id.name == binding.name))
        }
        BindingPattern::ObjectPattern(obj) if obj.rest.is_none() => {
            let Some(Expression::Identifier(ret)) = key.body.as_expression() else {
                return false;
            };
            obj.properties.iter().any(|prop| {
                !prop.key.is_computed()
                    && prop.key.static_name().is_some_and(|n| n == field)
                    && matches!(&prop.value, BindingPattern::BindingIdentifier(b) if b.name == ret.name)
            })
        }
        _ => false,
    }
}

impl<'a> Visit<'a> for Lists<'_, '_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        walk::walk_call_expression(self, call);
        let Expression::Identifier(id) = &call.callee else {
            return;
        };
        let Some(symbol) = id
            .reference_id
            .get()
            .and_then(|id| self.scoping.get_reference(id).symbol_id())
        else {
            return;
        };
        let observing =
            self.observations.contains(&symbol) && matches!(call.arguments.len(), 2..=4);
        let listed = self.lists.contains(&symbol) && matches!(call.arguments.len(), 2 | 3);
        if !observing && !listed {
            return;
        }
        if call
            .arguments
            .iter()
            .any(|argument| matches!(argument, Argument::SpreadElement(_)))
        {
            return;
        }
        // Hoist pure inline key arrows of 3-arg `list(rows, key, render)` — including destructured
        // params `({ id }) => id` — so unchanged row arrays take the O(1) same-list fast path.
        if listed
            && call.arguments.len() == 3
            && let Argument::ArrowFunctionExpression(key_fn) = &call.arguments[1]
            && !key_fn.r#async
            && key_fn.params.rest.is_none()
            && !key_fn.params.items.is_empty()
            && key_fn.params.items.len() <= 2
            && key_fn.params.items.iter().all(|p| p.initializer.is_none())
            && let Some(body) = key_fn.body.as_expression()
        {
            let mut param_syms = Vec::with_capacity(key_fn.params.items.len());
            let mut param_srcs = Vec::with_capacity(key_fn.params.items.len());
            let mut ok = true;
            for p in &key_fn.params.items {
                if collect_key_param_syms(&p.pattern, &mut param_syms) {
                    let span = p.pattern.span();
                    param_srcs.push(&self.source[span.start as usize..span.end as usize]);
                } else {
                    ok = false;
                    break;
                }
            }
            if ok && pure_key_expr(body, self.scoping, &param_syms) {
                let hoisted_name = format!("{}i{}", self.prefix, self.key_hoists.len());
                let body_src = &self.source[body.span().start as usize..body.span().end as usize];
                self.key_hoists.push(format!(
                    "const {hoisted_name}=({})=>({body_src});",
                    param_srcs.join(",")
                ));
                self.insertions.push((key_fn.span, hoisted_name));
            }
        }
        // For 3/4-arg `observe(source, select, render, equals?)`, capture from all inline callbacks.
        if observing && call.arguments.len() >= 3 {
            let Some(Argument::ArrowFunctionExpression(select_cb)) = call.arguments.get(1) else {
                return;
            };
            let Some(Argument::ArrowFunctionExpression(render_cb)) = call.arguments.get(2) else {
                return;
            };
            let equals_cb = match call.arguments.get(3) {
                None => None,
                Some(Argument::ArrowFunctionExpression(eq)) => Some(eq),
                _ => return,
            };
            let available = |id| {
                self.scoping.symbol_flags(id).is_function()
                    || self.semantic.symbol_declaration(id).span().end <= call.span.start
            };
            let mut captures = Captures {
                scoping: self.scoping,
                callback: select_cb.span,
                call_start: call.span.start,
                in_handler: false,
                observation_binding: Some(&available),
                row: None,
                row_fields: HashMap::new(),
                paths: vec![],
                unknown: false,
            };
            captures.visit_arrow_function_expression(select_cb);
            captures.callback = render_cb.span;
            captures.visit_arrow_function_expression(render_cb);
            if let Some(eq) = equals_cb {
                captures.callback = eq.span;
                captures.visit_arrow_function_expression(eq);
            }
            if captures.unknown {
                return;
            }
            let site = format!("{}c{}", self.prefix, self.sites.len());
            self.sites.push(format!("const {site}=Symbol();"));
            let (mut values, _) = captures.values();
            values.insert(0, site);
            let end = call.arguments.last().unwrap().span().end;
            self.insertions
                .push((Span::new(end, end), format!(",[{}]", values.join(","))));
            return;
        }
        let Some(Argument::ArrowFunctionExpression(callback)) = call.arguments.last() else {
            return;
        };
        // The name can precede its own initializer, e.g. const x = observe(s, () => <b onClick={() => x}/>).
        let available = |id| {
            self.scoping.symbol_flags(id).is_function()
                || self.semantic.symbol_declaration(id).span().end <= call.span.start
        };
        let mut row = None;
        let mut row_fields = HashMap::new();
        if !observing
            && let Some(param) = callback.params.items.first()
            && param.initializer.is_none()
        {
            match &param.pattern {
                BindingPattern::BindingIdentifier(id) => {
                    row = id
                        .symbol_id
                        .get()
                        .filter(|symbol| !self.scoping.symbol_is_mutated(*symbol));
                }
                BindingPattern::ObjectPattern(obj) => {
                    for prop in &obj.properties {
                        if !prop.key.is_computed()
                            && let Some(field) = prop.key.static_name()
                            && let Some(field_str) = field.as_str()
                            && let BindingPattern::BindingIdentifier(id) = &prop.value
                            && let Some(sym) = id.symbol_id.get()
                            && !self.scoping.symbol_is_mutated(sym)
                        {
                            row_fields.insert(sym, field_str.to_owned());
                        }
                    }
                }
                _ => {}
            }
        }
        let mut captures = Captures {
            scoping: self.scoping,
            callback: callback.span,
            call_start: call.span.start,
            in_handler: false,
            observation_binding: if observing { Some(&available) } else { None },
            row,
            row_fields,
            paths: vec![],
            unknown: false,
        };
        captures.visit_arrow_function_expression(callback);
        if captures.unknown {
            return;
        }
        let site = format!("{}c{}", self.prefix, self.sites.len());
        self.sites.push(format!("const {site}=Symbol();"));
        let (mut values, selection) = captures.values();
        let format_field = |access: &RowAccess| match access {
            RowAccess::Item => "false".to_owned(),
            RowAccess::Field(field) if inline_key(call, field) => "null".to_owned(),
            RowAccess::Field(field) => format!("\"{field}\""),
        };
        let hint = match selection.first() {
            Some((slot, Compared::Eq(RowAccess::Item))) => {
                // A scalar list can compare several independent cursors with the item.
                let mut hint = format!(",[{slot},false");
                for (other, compared) in &selection[1..] {
                    if matches!(compared, Compared::Eq(RowAccess::Item)) {
                        hint.push_str(&format!(",{other}"));
                    }
                }
                hint.push(']');
                hint
            }
            Some((slot, Compared::Eq(access))) => format!(",[{slot},{}]", format_field(access)),
            Some((slot, Compared::Record(access))) => {
                format!(",[\"record\",{slot},{}]", format_field(access))
            }
            Some((slot, Compared::Set(access))) => {
                format!(",[\"set\",{slot},{}]", format_field(access))
            }
            None => String::new(),
        };
        values.insert(0, site);
        if observing {
            let end = callback.span.end;
            self.insertions
                .push((Span::new(end, end), format!(",[{}]", values.join(","))));
            return;
        }
        // Defaults and rest parameters do not contribute to Function.length.
        let index_used = callback.params.items.len() >= 2 || callback.params.rest.is_some();
        let end = callback.span().end;
        self.insertions.push((
            Span::new(end, end),
            format!(",[{}],{index_used}{hint}", values.join(",")),
        ));
    }
    /// `<Row onPick={(id) => pick(row, id)} />`: a function prop of a view is a new function on
    /// every render and would make the view run every time. Marked with the values it reads,
    /// it counts as unchanged while they are the same.
    fn visit_jsx_opening_element(&mut self, element: &JSXOpeningElement<'a>) {
        walk::walk_jsx_opening_element(self, element);
        if !matches!(
            element.name,
            JSXElementName::IdentifierReference(_) | JSXElementName::MemberExpression(_)
        ) {
            return;
        }
        for attribute in &element.attributes {
            let JSXAttributeItem::Attribute(attribute) = attribute else {
                continue;
            };
            let Some(JSXAttributeValue::ExpressionContainer(container)) = &attribute.value else {
                continue;
            };
            if let Some(Expression::Identifier(id)) = container.expression.as_expression()
                && let Some(symbol) = id
                    .reference_id
                    .get()
                    .and_then(|id| self.scoping.get_reference(id).symbol_id())
                && let Some(getter) = self.named.remove(&symbol)
            {
                let site = format!("{}c{}", self.prefix, self.sites.len());
                self.sites.push(format!("const {site}=Symbol();"));
                let mut values = getter.values;
                values.insert(0, site);
                // Annotate once, at the declaration's lexical scope. This preserves the inferred
                // function name and identity, avoids shadowed names at use sites, and shares one
                // site across multiple props without overwriting the function's capture metadata.
                self.insertions.push((
                    Span::new(getter.end, getter.end),
                    format!(
                        ";{}.captured({},[{}]);",
                        self.runtime,
                        getter.name,
                        values.join(",")
                    ),
                ));
                continue;
            }
            // An object or array literal is likewise new on every render and equal to the
            // previous one while the values it reads are the same.
            let Some(expression) = container.expression.as_expression() else {
                continue;
            };
            let span = match expression {
                Expression::ArrowFunctionExpression(callback) => {
                    if callback.r#async {
                        continue;
                    }
                    callback.span
                }
                Expression::ObjectExpression(object) => object.span,
                Expression::ArrayExpression(array) => array.span,
                _ => continue,
            };
            let mut captures = Captures {
                scoping: self.scoping,
                callback: span,
                call_start: span.start,
                row: None,
                row_fields: HashMap::new(),
                observation_binding: None,
                in_handler: false,
                paths: vec![],
                unknown: false,
            };
            captures.visit_expression(expression);
            if captures.unknown {
                continue;
            }
            // Two values reading the same outer values are the same only at one site.
            let site = format!("{}c{}", self.prefix, self.sites.len());
            self.sites.push(format!("const {site}=Symbol();"));
            let (mut values, _) = captures.values();
            values.insert(0, site);
            self.insertions.push((
                Span::new(span.start, span.start),
                format!("{}.captured(", self.runtime),
            ));
            self.insertions.push((
                Span::new(span.end, span.end),
                format!(",[{}])", values.join(",")),
            ));
        }
    }
}

/// Insertions that record the captured values of inline list and observation callbacks and of function
/// props of views, and the hoisted declarations those insertions refer to.
pub fn insertions(
    source: &str,
    program: &Program<'_>,
    semantic: &Semantic<'_>,
    import_source: &str,
    prefix: &str,
    runtime: &str,
) -> (Vec<(Span, String)>, Vec<String>) {
    let scoping = semantic.scoping();
    let mut observations = vec![];
    let mut lists = vec![];
    let mut factories = vec![];
    for statement in &program.body {
        let Statement::ImportDeclaration(import) = statement else {
            continue;
        };
        if import.source.value != import_source || import.import_kind.is_type() {
            continue;
        }
        for specifier in import.specifiers.iter().flatten() {
            if let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier
                && let Some(symbol) = specifier.local.symbol_id.get()
            {
                let name = specifier.imported.name();
                if name == "observe" {
                    observations.push(symbol);
                }
                if name == "list" {
                    lists.push(symbol);
                }
                if matches!(name.as_str(), "list" | "view") {
                    factories.push(symbol);
                }
            }
        }
    }
    let mut named = NamedGetters {
        factories,
        snapshots: HashSet::new(),
        scoping,
        getters: HashMap::new(),
    };
    named.visit_program(program);
    let mut visitor = Lists {
        source,
        semantic,
        observations,
        named: named.getters,
        scoping,
        lists,
        insertions: vec![],
        sites: vec![],
        key_hoists: vec![],
        prefix,
        runtime,
    };
    visitor.visit_program(program);
    visitor.sites.extend(visitor.key_hoists);
    (visitor.insertions, visitor.sites)
}
