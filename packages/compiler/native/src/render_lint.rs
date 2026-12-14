//! Optional lint diagnostics for suspicious render work.
//! These heuristics are never used to generate code or authorize runtime operations.
//! Imported helpers follow the pure-render authoring contract; no source is loaded.
use crate::{analysis::Index, lower::Options};
use oxc::{
    ast::ast::*,
    ast_visit::{Visit, walk},
    span::{GetSpan, Span},
    syntax::symbol::SymbolId,
};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    rc::Rc,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Phase {
    Render,
    Event,
    Callback,
    Host,
    Initializer,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Ownership {
    Borrowed,
    Shallow,
    Deep,
}
#[derive(Clone, Copy)]
pub enum Callable<'a> {
    Arrow(&'a ArrowFunctionExpression<'a>),
    Function(&'a Function<'a>),
}
impl<'a> Callable<'a> {
    fn span(self) -> Span {
        match self {
            Self::Arrow(f) => f.span,
            Self::Function(f) => f.span,
        }
    }
    pub(super) fn params(self) -> &'a FormalParameters<'a> {
        match self {
            Self::Arrow(f) => &f.params,
            Self::Function(f) => &f.params,
        }
    }
    fn asynchronous(self) -> bool {
        match self {
            Self::Arrow(f) => f.r#async,
            Self::Function(f) => f.r#async,
        }
    }
}
type Bindings<'a> = BTreeMap<SymbolId, Value<'a>>;
#[derive(Clone)]
struct FunctionValue<'a> {
    callable: Callable<'a>,
    bindings: Rc<Bindings<'a>>,
    receiver: Option<Box<Value<'a>>>,
}
#[derive(Clone)]
enum Kind<'a> {
    Unknown(String),
    Opaque,
    Scalar(Option<String>),
    Data,
    Native,
    Object(&'a ObjectExpression<'a>, Rc<Bindings<'a>>),
    Array(&'a ArrayExpression<'a>, Rc<Bindings<'a>>),
    Function(FunctionValue<'a>),
    Global(String, Vec<String>),
    Import(String, Vec<String>),
    Member(Box<Value<'a>>, String),
    Union(Vec<Value<'a>>),
    Api(String, Vec<String>, Vec<Value<'a>>),
    Compiled,
}
#[derive(Clone)]
struct Value<'a> {
    kind: Kind<'a>,
    ownership: Ownership,
    native_type: Option<&'static str>,
    reads: BTreeSet<SymbolId>,
    // Ambient objects are stable only while their reachable properties cannot change.
    ambient: BTreeSet<SymbolId>,
    source: Option<(Span, Vec<Option<String>>)>,
    // Allocated by the view body: a callback that mutates it loses the change on the next render.
    render_local: bool,
    // Read from a field of a captured object; handing it to other code does not hand over its owner.
    field: bool,
}
impl<'a> Value<'a> {
    fn new(kind: Kind<'a>) -> Self {
        Self {
            kind,
            ownership: Ownership::Borrowed,
            native_type: None,
            reads: BTreeSet::new(),
            ambient: BTreeSet::new(),
            source: None,
            render_local: false,
            field: false,
        }
    }
    fn unknown(reason: impl Into<String>) -> Self {
        Self::new(Kind::Unknown(reason.into()))
    }
    fn scalar() -> Self {
        Self::new(Kind::Scalar(None))
    }
    fn data() -> Self {
        Self::new(Kind::Data)
    }
    fn owned(deep: bool) -> Self {
        let mut value = Self::new(Kind::Native);
        value.ownership = if deep {
            Ownership::Deep
        } else {
            Ownership::Shallow
        };
        value
    }
    fn with_reads(mut self, input: &Self) -> Self {
        self.reads.extend(&input.reads);
        self
    }
    fn callable(&self) -> bool {
        matches!(
            self.kind,
            Kind::Function(_) | Kind::Import(..) | Kind::Global(..) | Kind::Api(..)
        )
    }
}
#[derive(Clone)]
pub struct Issue {
    pub span: Span,
    pub message: String,
    pub unprovable: bool,
}
impl Issue {
    fn invalid(span: Span, message: impl Into<String>) -> Self {
        Self {
            span,
            message: message.into(),
            unprovable: false,
        }
    }
    fn unknown(span: Span, message: impl Into<String>) -> Self {
        Self {
            span,
            message: format!("Cannot prove {}", message.into()),
            unprovable: true,
        }
    }
}
pub fn check<'a>(index: &Index<'a, '_>, function: Callable<'a>, options: &Options) -> Vec<Issue> {
    let parameters = match function {
        Callable::Arrow(function) => &function.params,
        Callable::Function(function) => &function.params,
    };
    let mut analyzer = Analyzer {
        index,
        options,
        phase: Phase::Render,
        attribute_phase: Phase::Event,
        bindings: Rc::new(BTreeMap::new()),
        receiver: None,
        scopes: vec![function.span()],
        resolving: HashSet::new(),
        checking: HashSet::new(),
        error: None,
        issues: Vec::new(),
        steps: 0,
        auditing_ambient: false,
        ambient_proofs: HashMap::new(),
        audit_root: None,
        ambient_mutated: false,
    };
    let mut bindings = BTreeMap::new();
    for (position, parameter) in parameters.items.iter().enumerate() {
        let mut value = Value::data();
        if position == 0 {
            value.reads.extend(
                index
                    .binding_names(parameter.pattern.span())
                    .into_iter()
                    .map(|(id, _)| id),
            );
        } else {
            value.kind = Kind::Global("<dispatch>".into(), vec![]);
        }
        analyzer.bind(&parameter.pattern, value, &mut bindings, 0);
    }
    analyzer.bindings = Rc::new(bindings);
    analyzer.issues.extend(analyzer.error.take());
    analyzer.recover(|analyzer| match function {
        Callable::Arrow(function) => analyzer.visit_arrow_function_body(&function.body),
        Callable::Function(function) => {
            if let Some(body) = &function.body {
                analyzer.visit_function_body(body);
            }
        }
    });
    analyzer.issues
}
/// A function under analysis, keyed by the ownership of its arguments.
type Invocation = (Span, Phase, Vec<(Ownership, bool)>);
struct Analyzer<'a, 's> {
    index: &'s Index<'a, 's>,
    options: &'s Options,
    phase: Phase,
    attribute_phase: Phase,
    bindings: Rc<Bindings<'a>>,
    receiver: Option<Value<'a>>,
    scopes: Vec<Span>,
    resolving: HashSet<SymbolId>,
    checking: HashSet<Invocation>,
    // The issue aborting the current statement or JSX slot; `recover` records it and moves on.
    error: Option<Issue>,
    issues: Vec<Issue>,
    steps: usize,
    auditing_ambient: bool,
    ambient_proofs: HashMap<SymbolId, bool>,
    audit_root: Option<SymbolId>,
    ambient_mutated: bool,
}
fn unwrap<'a>(mut e: &'a Expression<'a>) -> &'a Expression<'a> {
    loop {
        e = match e {
            Expression::ParenthesizedExpression(n) => &n.expression,
            Expression::TSAsExpression(n) => &n.expression,
            Expression::TSSatisfiesExpression(n) => &n.expression,
            Expression::TSNonNullExpression(n) => &n.expression,
            _ => return e,
        };
    }
}
impl<'a> Analyzer<'a, '_> {
    // Passing a source does not read its published state, but evaluating the
    // reference still executes calls, computed keys and other expressions.
    fn visit_source_reference(&mut self, expression: &'a Expression<'a>) {
        match unwrap(expression) {
            Expression::StaticMemberExpression(member) => {
                self.visit_source_reference(&member.object);
            }
            Expression::ComputedMemberExpression(member) => {
                self.visit_source_reference(&member.object);
                self.visit_expression(&member.expression);
            }
            _ => self.visit_expression(expression),
        }
    }

    /// Analyze one statement or JSX slot, so a view reports every independent issue.
    fn recover(&mut self, analyze: impl FnOnce(&mut Self)) {
        if self.error.is_some() {
            return;
        }
        analyze(self);
        // Recovering inside a helper can meet the same cause again at its call site.
        if let Some(issue) = self.error.take()
            && !self
                .issues
                .iter()
                .any(|known| known.message == issue.message)
        {
            self.issues.push(issue);
        }
    }
    fn fail(&mut self, issue: Issue) {
        if self.auditing_ambient {
            return;
        }
        if self.error.is_none() {
            self.error = Some(issue);
        }
    }
    fn local_owned_container(&self, id: SymbolId) -> bool {
        let is_fresh_literal = |e: &Expression<'_>| {
            matches!(
                unwrap(e),
                Expression::ArrayExpression(_) | Expression::ObjectExpression(_)
            )
        };
        let Some(decl) = self.index.declarators.get(&id) else {
            return false;
        };
        if !decl.init.as_ref().is_some_and(is_fresh_literal) {
            return false;
        }
        for assign in &self.index.assignments {
            if let AssignmentTarget::AssignmentTargetIdentifier(target) = &assign.left
                && self.index.symbol(target) == Some(id)
                && (assign.operator != AssignmentOperator::Assign
                    || !is_fresh_literal(&assign.right))
            {
                return false;
            }
        }
        true
    }
    fn local(&self, id: SymbolId) -> bool {
        self.scopes
            .iter()
            .any(|scope| scope.contains_inclusive(self.index.scoping.symbol_span(id)))
    }
    fn symbol(&mut self, id: SymbolId, bindings: &Rc<Bindings<'a>>, depth: usize) -> Value<'a> {
        if let Some(value) = bindings.get(&id) {
            return value.clone();
        }
        if depth > 80 || !self.resolving.insert(id) {
            return Value::unknown("a recursive value's provenance");
        }
        let flags = self.index.scoping.symbol_flags(id);
        let mut value = if self.index.scoping.symbol_is_mutated(id)
            || (flags.is_variable()
                && !flags.is_const_variable()
                && !flags.is_function_scoped_declaration())
        {
            let name = self.index.scoping.symbol_name(id);
            // A local `let` initialized and reassigned only to fresh array/object literals
            // (e.g. `let points = []; ...; points = []; points.push(...)`) is owned data.
            if self.local(id) && self.local_owned_container(id) {
                Value::owned(true)
            } else if self.local(id) {
                Value::unknown(format!(
                    "Reassigned local variable {name} cannot be proven pure when called or mutated. Use const or an inline helper."
                ))
            } else {
                Value::unknown(format!(
                    "Mutable capture {name} is not a model dependency. Pass immutable data through the model."
                ))
            }
        } else if let Some((module, path)) = self.index.imports.get(&id) {
            Value::new(Kind::Import(module.clone(), path.clone()))
        } else if let Some(function) = self.index.functions.get(&id) {
            Value::new(Kind::Function(FunctionValue {
                callable: Callable::Function(function),
                bindings: bindings.clone(),
                receiver: None,
            }))
        } else if let Some(declaration) = self.index.declarators.get(&id)
            && !self.local(id)
            && declaration.init.as_ref().is_some_and(|e| {
                matches!(
                    unwrap(e),
                    Expression::YieldExpression(_) | Expression::AwaitExpression(_)
                )
            })
        {
            // Setup code resolved this value before creating the view; treat it like a
            // captured const, proven while nothing writes to it.
            let mut value = Value::data();
            value.ambient.insert(id);
            value
        } else if let Some(declaration) = self.index.declarators.get(&id) {
            let declaration = *declaration;
            let local = self.local(id);
            let previous_phase = self.phase;
            if !local {
                self.phase = Phase::Initializer;
            }
            let input = declaration
                .init
                .as_ref()
                .map(|e| self.resolve(e, bindings, depth + 1))
                .unwrap_or_else(Value::data);
            let mut values = BTreeMap::new();
            self.bind(&declaration.id, input, &mut values, depth + 1);
            self.phase = previous_phase;
            let mut result = values
                .remove(&id)
                .unwrap_or_else(|| Value::unknown("this destructured value's provenance"));
            if !local
                && matches!(result.kind, Kind::Unknown(_))
                && declaration.init.as_ref().is_some_and(|e| {
                    matches!(
                        unwrap(e),
                        Expression::CallExpression(_) | Expression::NewExpression(_)
                    )
                })
            {
                result.kind = Kind::Opaque;
            }
            // A view-body local is allocated per render, so render-time work owns it.
            // Callbacks run after render: mutating that local there changes nothing visible.
            if !local
                || (self.phase != Phase::Render
                    && self
                        .scopes
                        .iter()
                        .skip(1)
                        .all(|scope| !scope.contains_inclusive(self.index.scoping.symbol_span(id))))
            {
                result.ownership = Ownership::Borrowed;
                result.render_local = local
                    && matches!(
                        result.kind,
                        Kind::Object(..) | Kind::Array(..) | Kind::Native
                    );
                if !local
                    && matches!(
                        result.kind,
                        Kind::Object(..)
                            | Kind::Array(..)
                            | Kind::Data
                            | Kind::Native
                            | Kind::Unknown(_)
                    )
                {
                    result.ambient.insert(id);
                }
            }
            result
        } else if !self.local(id) && flags.is_function_scoped_declaration() {
            // A parameter of an enclosing factory is configuration fixed for the views it
            // creates. Like a captured const, it is proven only while nothing writes to it.
            let mut value = Value::data();
            value.ambient.insert(id);
            value
        } else {
            Value::unknown(format!(
                "the provenance of {}",
                self.index.scoping.symbol_name(id)
            ))
        };
        if self.index.scoping.symbol_is_mutated(id) && self.local(id) {
            value.ambient.clear();
        }
        if !self.local(id)
            && !matches!(
                value.kind,
                Kind::Function(_) | Kind::Object(..) | Kind::Array(..) | Kind::Native
            )
        {
            value.source = None;
        }
        self.resolving.remove(&id);
        value
    }
    fn bind(
        &mut self,
        pattern: &'a BindingPattern<'a>,
        input: Value<'a>,
        output: &mut Bindings<'a>,
        depth: usize,
    ) {
        if depth > 80 {
            return;
        }
        match pattern {
            BindingPattern::BindingIdentifier(id) => {
                output.insert(id.symbol_id.get().unwrap(), input);
            }
            BindingPattern::AssignmentPattern(n) => {
                let previous = self.bindings.clone();
                self.bindings = Rc::new(output.clone());
                self.visit_expression(&n.right);
                self.bindings = previous;
                let default = self.resolve(&n.right, &Rc::new(output.clone()), depth + 1);
                self.bind(&n.left, self.join(vec![input, default]), output, depth + 1);
            }
            BindingPattern::ObjectPattern(n) => {
                for property in &n.properties {
                    if let Some(expression) = property.key.as_expression() {
                        let previous = self.bindings.clone();
                        self.bindings = Rc::new(output.clone());
                        self.visit_expression(expression);
                        self.bindings = previous;
                    }
                    let name = self.key(&property.key, &Rc::new(output.clone()), depth + 1);
                    let value = name
                        .map(|name| self.member(input.clone(), &name, depth + 1))
                        .unwrap_or_else(|| Value::unknown("a dynamic property"));
                    self.bind(&property.value, value, output, depth + 1);
                }
                if let Some(rest) = &n.rest {
                    // Exclusions cannot introduce effects; retaining the original
                    // field provenance is conservative for every retained member.
                    let mut rest_value = input.clone();
                    rest_value.ownership = Ownership::Shallow;
                    self.bind(&rest.argument, rest_value, output, depth + 1);
                }
            }
            BindingPattern::ArrayPattern(n) => {
                for (position, element) in n.elements.iter().enumerate() {
                    if let Some(element) = element.as_binding_pattern() {
                        let value = self.member(input.clone(), &position.to_string(), depth + 1);
                        self.bind(element, value, output, depth + 1);
                    }
                }
                if let Some(rest) = &n.rest {
                    self.bind(
                        &rest.argument,
                        Value::owned(false).with_reads(&input),
                        output,
                        depth + 1,
                    );
                }
            }
        }
    }
    fn key(
        &mut self,
        key: &'a PropertyKey<'a>,
        bindings: &Rc<Bindings<'a>>,
        depth: usize,
    ) -> Option<String> {
        if !key.is_computed() {
            return key
                .static_name()
                .and_then(|name| name.as_str().map(str::to_owned));
        }
        key.as_expression()
            .and_then(|e| match self.resolve(e, bindings, depth + 1).kind {
                Kind::Scalar(value) => value,
                _ => None,
            })
    }
    fn join(&self, mut values: Vec<Value<'a>>) -> Value<'a> {
        if values.len() == 1 {
            return values.pop().unwrap();
        }
        let mut result = Value::new(Kind::Union(vec![]));
        result.ownership = if values.iter().all(|v| v.ownership == Ownership::Deep) {
            Ownership::Deep
        } else if values.iter().all(|v| v.ownership != Ownership::Borrowed) {
            Ownership::Shallow
        } else {
            Ownership::Borrowed
        };
        for value in &values {
            result.reads.extend(&value.reads);
            result.ambient.extend(&value.ambient);
        }
        result.kind = Kind::Union(values);
        result
    }
    fn function_value(f: &'a Function<'a>, bindings: &Rc<Bindings<'a>>) -> Value<'a> {
        Value::new(Kind::Function(FunctionValue {
            callable: Callable::Function(f),
            bindings: bindings.clone(),
            receiver: None,
        }))
    }
    fn resolve(
        &mut self,
        e: &'a Expression<'a>,
        bindings: &Rc<Bindings<'a>>,
        depth: usize,
    ) -> Value<'a> {
        if depth > 80 {
            return Value::unknown("a value beyond the analysis depth limit");
        }
        let mut value = match unwrap(e) {
            Expression::Identifier(id)
                if self.index.symbol(id).is_none()
                    && ["undefined", "NaN", "Infinity"].contains(&id.name.as_str()) =>
            {
                Value::scalar()
            }
            Expression::Identifier(id) => self
                .index
                .symbol(id)
                .map(|id| self.symbol(id, bindings, depth + 1))
                .unwrap_or_else(|| Value::new(Kind::Global(id.name.to_string(), vec![]))),
            Expression::ThisExpression(_) => self
                .receiver
                .clone()
                .unwrap_or_else(|| Value::unknown("an unbound this receiver")),
            Expression::StringLiteral(n) => {
                Value::new(Kind::Scalar(n.value.as_str().map(str::to_owned)))
            }
            Expression::NumericLiteral(n) => Value::new(Kind::Scalar(Some(n.value.to_string()))),
            Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_)
            | Expression::BigIntLiteral(_)
            | Expression::RegExpLiteral(_) => Value::scalar(),
            Expression::TemplateLiteral(n) if n.expressions.is_empty() => Value::new(Kind::Scalar(
                n.quasis.first().map(|q| q.value.raw.to_string()),
            )),
            Expression::ArrowFunctionExpression(f) => Value::new(Kind::Function(FunctionValue {
                callable: Callable::Arrow(f),
                bindings: bindings.clone(),
                receiver: self.receiver.clone().map(Box::new),
            })),
            Expression::FunctionExpression(f) => Self::function_value(f, bindings),
            Expression::ObjectExpression(n) => {
                let mut v = Value::new(Kind::Object(
                    n,
                    self.container_bindings(n.span, bindings, depth + 1),
                ));
                v.ownership = Ownership::Shallow;
                v
            }
            Expression::ArrayExpression(n) => {
                let mut v = Value::new(Kind::Array(
                    n,
                    self.container_bindings(n.span, bindings, depth + 1),
                ));
                v.ownership = Ownership::Shallow;
                v
            }
            Expression::StaticMemberExpression(n) => {
                let object = self.resolve(&n.object, bindings, depth + 1);
                self.member(object, &n.property.name, depth + 1)
            }
            Expression::ComputedMemberExpression(n) => {
                let object = self.resolve(&n.object, bindings, depth + 1);
                let name = n
                    .static_property_name()
                    .and_then(|s| s.as_str().map(str::to_owned))
                    .or_else(
                        || match self.resolve(&n.expression, bindings, depth + 1).kind {
                            Kind::Scalar(s) => s,
                            _ => None,
                        },
                    );
                name.map(|name| self.member(object.clone(), &name, depth + 1))
                    .unwrap_or_else(|| Value::data().with_reads(&object))
            }
            Expression::CallExpression(call) => {
                if self.index.compiled_views.contains(&call.span) {
                    Value::new(Kind::Compiled)
                } else {
                    let callee = self.resolve(&call.callee, bindings, depth + 1);
                    let arguments = call
                        .arguments
                        .iter()
                        .filter_map(Argument::as_expression)
                        .map(|e| self.resolve(e, bindings, depth + 1))
                        .collect::<Vec<_>>();
                    self.returned(callee, &arguments, call.span, depth + 1)
                }
            }
            Expression::NewExpression(n) => {
                let callee = self.resolve(&n.callee, bindings, depth + 1);
                match callee.kind {
                    Kind::Global(ref root, ref path)
                        if (path.is_empty() || root == "Intl")
                            && [
                                "Array",
                                "Map",
                                "Set",
                                "Date",
                                "RegExp",
                                "Intl",
                                "URL",
                                "URLSearchParams",
                                "Error",
                                "TypeError",
                                "RangeError",
                                "SyntaxError",
                            ]
                            .contains(&root.as_str()) =>
                    {
                        let mut value = Value::owned(false);
                        if root == "Intl" && path.as_slice() == ["Segmenter"] {
                            value.native_type = Some("Intl.Segmenter");
                        }
                        value
                    }
                    _ => Value::unknown("the result of this constructor"),
                }
            }
            Expression::ConditionalExpression(n) => {
                let a = self.resolve(&n.consequent, bindings, depth + 1);
                let b = self.resolve(&n.alternate, bindings, depth + 1);
                self.join(vec![a, b])
            }
            Expression::LogicalExpression(n) => {
                let a = self.resolve(&n.left, bindings, depth + 1);
                let b = self.resolve(&n.right, bindings, depth + 1);
                self.join(vec![a, b])
            }
            Expression::SequenceExpression(n) => n
                .expressions
                .last()
                .map(|e| self.resolve(e, bindings, depth + 1))
                .unwrap_or_else(Value::scalar),
            Expression::JSXElement(_) | Expression::JSXFragment(_) => Value::new(Kind::Compiled),
            Expression::AssignmentExpression(n) => self.resolve(&n.right, bindings, depth + 1),
            Expression::AwaitExpression(_)
            | Expression::YieldExpression(_)
            | Expression::ImportExpression(_) => Value::unknown("an asynchronous value"),
            _ => Value::scalar(),
        };
        // This records lexical inputs even for unevaluated closures: their snapshot
        // identity is part of the value created by the expression.
        for reference in self.index.references(e.span()) {
            if let Some(input) = reference.symbol.and_then(|id| bindings.get(&id)) {
                value.reads.extend(&input.reads);
            }
        }
        if value.source.is_none() {
            value.source = Some((e.span(), vec![]));
        }
        value
    }
    fn container_bindings(
        &mut self,
        span: Span,
        bindings: &Rc<Bindings<'a>>,
        depth: usize,
    ) -> Rc<Bindings<'a>> {
        // Container fields are resolved lazily, potentially after the allocating helper
        // has returned. Preserve its locals' provenance before leaving that scope.
        let locals = self
            .index
            .references(span)
            .filter_map(|reference| reference.symbol)
            .filter(|id| {
                self.local(*id)
                    && !bindings.contains_key(id)
                    && self.index.declarators.contains_key(id)
            })
            .collect::<BTreeSet<_>>();
        if locals.is_empty() {
            return bindings.clone();
        }
        let mut captured = (**bindings).clone();
        for id in locals {
            captured.insert(id, self.symbol(id, bindings, depth + 1));
        }
        Rc::new(captured)
    }
    fn member(&mut self, mut object: Value<'a>, name: &str, depth: usize) -> Value<'a> {
        if depth > 80 {
            return Value::unknown("a member beyond the analysis depth limit");
        }
        if !object.ambient.is_empty() && self.ambient_written(&object.ambient) {
            return Value::unknown("a captured object whose properties can mutate")
                .with_reads(&object);
        }
        let mut selected = match object.kind.clone() {
            Kind::Object(n, bindings) => {
                let mut selected = None;
                for property in n.properties.iter().rev() {
                    if let ObjectPropertyKind::SpreadProperty(spread) = property {
                        let spread = self.resolve(&spread.argument, &bindings, depth + 1);
                        if let Some(value) = self.known_field(spread, name, depth + 1) {
                            selected = Some(value);
                            break;
                        }
                        continue;
                    }
                    let Some(key) = property
                        .key()
                        .and_then(|key| self.key(key, &bindings, depth + 1))
                    else {
                        selected = Some(Value::unknown("a computed object property"));
                        break;
                    };
                    if key != name {
                        continue;
                    }
                    let mut value = match property {
                        ObjectPropertyKind::ObjectProperty(p) => {
                            self.resolve(&p.value, &bindings, depth + 1)
                        }
                        ObjectPropertyKind::MethodProperty(p) => {
                            Self::function_value(&p.value, &bindings)
                        }
                        ObjectPropertyKind::SpreadProperty(_) => unreachable!(),
                    };
                    if let Kind::Function(function) = &mut value.kind {
                        function.receiver = Some(Box::new(object.clone()));
                    }
                    if let ObjectPropertyKind::MethodProperty(method) = property
                        && method.kind == ObjectMethodKind::Get
                    {
                        self.invoke(value.clone(), &[], method.span, self.phase);
                        value = self.returned(value, &[], method.span, depth + 1);
                    }
                    selected = Some(value);
                    break;
                }
                selected.unwrap_or_else(|| {
                    Value::new(Kind::Member(Box::new(object.clone()), name.into()))
                })
            }
            Kind::Array(n, bindings) => {
                if let Ok(position) = name.parse::<usize>() {
                    n.elements
                        .get(position)
                        .and_then(ArrayExpressionElement::as_expression)
                        .map(|e| self.resolve(e, &bindings, depth + 1))
                        .unwrap_or_else(Value::data)
                } else {
                    Value::new(Kind::Member(Box::new(object.clone()), name.into()))
                }
            }
            Kind::Native
                if object.ownership == Ownership::Deep && name.parse::<usize>().is_ok() =>
            {
                let mut value = Value::new(Kind::Native);
                value.ownership = Ownership::Deep;
                value
            }
            Kind::Global(root, mut path) => {
                path.push(name.into());
                Value::new(Kind::Global(root, path))
            }
            Kind::Import(root, mut path) => {
                path.push(name.into());
                Value::new(Kind::Import(root, path))
            }
            Kind::Api(root, mut path, callbacks) => {
                path.push(name.into());
                Value::new(Kind::Api(root, path, callbacks))
            }
            Kind::Union(values) => {
                let results = values
                    .into_iter()
                    .map(|v| self.member(v, name, depth + 1))
                    .collect();
                self.join(results)
            }
            Kind::Opaque => Value::unknown(
                "property access on an opaque captured value; pass its immutable result through the model",
            ),
            Kind::Unknown(_) => Value::new(Kind::Member(Box::new(object.clone()), name.into())),
            _ => Value::new(Kind::Member(Box::new(object.clone()), name.into())),
        };
        if object.ownership == Ownership::Deep {
            selected.ownership = Ownership::Deep;
        }
        if selected.source.is_none() {
            selected.source = object.source.clone().map(|(span, mut path)| {
                path.push(Some(name.into()));
                (span, path)
            });
        }
        selected.reads.append(&mut object.reads);
        selected.field |= !object.ambient.is_empty();
        selected.ambient.extend(object.ambient);
        selected
    }
    fn known_field(&mut self, object: Value<'a>, name: &str, depth: usize) -> Option<Value<'a>> {
        // Known empty spreads preserve earlier fields. An unresolved spread may
        // override every earlier field and must never be treated as absent.
        if let Kind::Object(n, bindings) = &object.kind {
            let mut possible = false;
            for property in &n.properties {
                let key = property
                    .key()
                    .and_then(|key| self.key(key, bindings, depth + 1));
                possible |= key.is_none() || key.as_deref() == Some(name);
            }
            if !possible {
                return None;
            }
        }
        Some(self.member(object, name, depth + 1))
    }
    fn ambient_written(&mut self, roots: &BTreeSet<SymbolId>) -> bool {
        if self.auditing_ambient {
            return false;
        }
        for root in roots {
            if let Some(written) = self.ambient_proofs.get(root) {
                if *written {
                    return true;
                }
                continue;
            }
            let roots = BTreeSet::from([*root]);
            let direct = self.index.writes.iter().any(|span| {
                self.index
                    .references(*span)
                    .next()
                    .and_then(|r| r.symbol)
                    .is_some_and(|id| self.aliases_root(id, &roots, &mut HashSet::new()))
            });
            let calls = self
                .index
                .calls
                .iter()
                .filter(|call| !self.index.compiled_views.contains(&call.span))
                .filter(|call| {
                    self.index.references(call.span).any(|r| {
                        r.symbol
                            .is_some_and(|id| self.aliases_root(id, &roots, &mut HashSet::new()))
                    })
                })
                .copied()
                .collect::<Vec<_>>();
            let mut written = direct;
            if !written {
                for call in calls {
                    // Reuse the same call/effect analysis. Disabling this recursive
                    // stability query does not grant ownership or suppress effects.
                    let mut audit = Analyzer {
                        index: self.index,
                        options: self.options,
                        phase: Phase::Render,
                        attribute_phase: Phase::Event,
                        bindings: Rc::new(BTreeMap::new()),
                        receiver: None,
                        scopes: vec![call.span],
                        resolving: HashSet::new(),
                        checking: HashSet::new(),
                        error: None,
                        issues: Vec::new(),
                        steps: 0,
                        auditing_ambient: true,
                        ambient_proofs: HashMap::new(),
                        audit_root: Some(*root),
                        ambient_mutated: false,
                    };
                    let callee = audit.expression_value(&call.callee);
                    let arguments = call
                        .arguments
                        .iter()
                        .filter_map(Argument::as_expression)
                        .map(|e| audit.expression_value(e))
                        .collect::<Vec<_>>();
                    audit.invoke(callee, &arguments, call.span, Phase::Render);
                    if audit.ambient_mutated {
                        written = true;
                        break;
                    }
                }
            }
            self.ambient_proofs.insert(*root, written);
            if written {
                return true;
            }
        }
        false
    }
    fn aliases_root(
        &self,
        id: SymbolId,
        roots: &BTreeSet<SymbolId>,
        seen: &mut HashSet<SymbolId>,
    ) -> bool {
        roots.contains(&id)
            || (seen.insert(id)
                && self.index.initializers.get(&id).is_some_and(|e| {
                    // Only expressions that can evaluate to the root (or an object inside it)
                    // alias it; literals, spreads and call results are separate objects.
                    may_alias(e)
                        && self.index.references(e.span()).any(|r| {
                            r.symbol
                                .is_some_and(|id| self.aliases_root(id, roots, seen))
                        })
                }))
    }
    fn arguments(
        &mut self,
        function: &FunctionValue<'a>,
        arguments: &[Value<'a>],
        depth: usize,
    ) -> Rc<Bindings<'a>> {
        let mut bindings = (*function.bindings).clone();
        for (position, parameter) in function.callable.params().items.iter().enumerate() {
            let mut input = arguments.get(position).cloned().unwrap_or_else(Value::data);
            if let Some(initializer) = &parameter.initializer {
                let previous = self.bindings.clone();
                self.bindings = Rc::new(bindings.clone());
                self.visit_expression(initializer);
                let default = self.expression_value(initializer);
                self.bindings = previous;
                input = self.join(vec![input, default]);
            }
            self.bind(&parameter.pattern, input, &mut bindings, depth + 1);
        }
        if let Some(rest) = &function.callable.params().rest {
            self.bind(
                &rest.rest.argument,
                Value::owned(false),
                &mut bindings,
                depth + 1,
            );
        }
        Rc::new(bindings)
    }
    // Prove the elements of a private, initially empty buffer from every insertion.
    // Direct receiver uses and reads are allowed; aliases, argument escapes, indexed writes
    // and unknown methods deliberately lose the proof rather than borrowing ownership.
    fn private_collection_element(
        &mut self,
        receiver: &Value<'a>,
        depth: usize,
    ) -> Option<Value<'a>> {
        if depth > 60 || receiver.ownership == Ownership::Borrowed {
            return None;
        }
        let (origin, path) = receiver.source.as_ref()?;
        if !path.is_empty() {
            return None;
        }
        let (symbol, declaration) = self
            .index
            .declarators
            .iter()
            .find(|(_, d)| d.init.as_ref().is_some_and(|e| e.span() == *origin))?;
        let symbol = *symbol;
        if !self.local(symbol) {
            return None;
        }
        let init = unwrap(declaration.init.as_ref()?);
        let map = match init {
            Expression::ArrayExpression(array) if array.elements.is_empty() => false,
            Expression::NewExpression(call)
                if call.arguments.is_empty()
                    && matches!(unwrap(&call.callee),Expression::Identifier(id) if id.name=="Map" && self.index.symbol(id).is_none()) =>
            {
                true
            }
            _ => return None,
        };
        let calls = self.index.calls.clone();
        let mut accepted = vec![];
        let mut inserted = vec![];
        for call in calls {
            if let Expression::Identifier(callee) = unwrap(&call.callee)
                && let Some((module, path)) = self
                    .index
                    .symbol(callee)
                    .and_then(|id| self.index.imports.get(&id))
                && self.framework(module)
                && path.as_slice() == ["list"]
                && let Some(argument) = call.arguments.first().and_then(Argument::as_expression)
                && let Expression::Identifier(id) = unwrap(argument)
                && self.index.symbol(id) == Some(symbol)
            {
                accepted.push(argument.span());
                continue;
            }
            let (object, name) = match unwrap(&call.callee) {
                Expression::StaticMemberExpression(member) => {
                    (&member.object, member.property.name.as_str())
                }
                _ => continue,
            };
            let Expression::Identifier(id) = unwrap(object) else {
                continue;
            };
            if self.index.symbol(id) != Some(symbol) {
                continue;
            }
            accepted.push(object.span());
            let positions: Vec<usize> = match (map, name) {
                (true, "set") => vec![1],
                (false, "push" | "unshift") => (0..call.arguments.len()).collect(),
                (true, "get" | "has" | "delete" | "clear" | "entries" | "keys" | "values") => {
                    vec![]
                }
                (
                    false,
                    "at" | "find" | "findLast" | "pop" | "shift" | "slice" | "filter" | "map"
                    | "join" | "includes" | "indexOf" | "forEach",
                ) => vec![],
                _ => return None,
            };
            for position in positions {
                let value = call.arguments.get(position)?.as_expression()?;
                let bindings = self.bindings.clone();
                inserted.push(self.resolve(value, &bindings, depth + 1));
            }
        }
        for reference in self
            .index
            .refs
            .iter()
            .filter(|reference| reference.symbol == Some(symbol))
        {
            if !accepted
                .iter()
                .chain(self.index.collection_reads.iter())
                .any(|span| span.contains_inclusive(reference.span))
            {
                return None;
            }
        }
        if inserted.is_empty() {
            None
        } else {
            Some(self.join(inserted))
        }
    }
    fn returned(
        &mut self,
        callee: Value<'a>,
        arguments: &[Value<'a>],
        span: Span,
        depth: usize,
    ) -> Value<'a> {
        if depth > 80 {
            return Value::unknown("a function's recursive return value");
        }
        let mut value = match callee.kind.clone() {
            Kind::Function(function) => {
                let bindings = self.arguments(&function, arguments, depth + 1);
                let old_receiver = self.receiver.clone();
                self.receiver = function.receiver.as_deref().cloned();
                self.scopes.push(function.callable.span());
                let expressions = return_expressions(function.callable);
                let values = expressions
                    .into_iter()
                    .map(|e| self.resolve(e, &bindings, depth + 1))
                    .collect::<Vec<_>>();
                let result = if values.is_empty() {
                    Value::scalar()
                } else {
                    self.join(values)
                };
                self.scopes.pop();
                self.receiver = old_receiver;
                result
            }
            Kind::Union(values) => {
                let values = values
                    .into_iter()
                    .map(|callee| self.returned(callee, arguments, span, depth + 1))
                    .collect();
                self.join(values)
            }
            Kind::Global(ref root, ref path) if root == "structuredClone" && path.is_empty() => {
                Value::owned(true)
            }
            Kind::Global(ref root, ref path)
                if root == "Object" && path.as_slice() == ["assign"] =>
            {
                let mut value = arguments.first().cloned().unwrap_or_else(Value::data);
                // An assignment changes the target fields; discard its previous shape.
                value.kind = Kind::Data;
                value.source = Some((span, vec![]));
                value
            }
            Kind::Global(ref root, ref path)
                if (root == "Array"
                    && (path.is_empty()
                        || matches!(path.first().map(String::as_str), Some("from" | "of"))))
                    || (root == "Object"
                        && matches!(
                            path.as_slice().first().map(String::as_str),
                            Some("fromEntries" | "entries" | "keys" | "values" | "groupBy")
                        )) =>
            {
                // Each call allocates a new container; its elements may still be borrowed.
                Value::owned(false)
            }
            Kind::Global(ref root, ref path) if root == "<dispatch>" && path.is_empty() => {
                Value::scalar()
            }
            Kind::Member(ref receiver, ref method)
                if [
                    "slice",
                    "map",
                    "filter",
                    "concat",
                    "flat",
                    "flatMap",
                    "toSorted",
                    "toReversed",
                    "toSpliced",
                ]
                .contains(&method.as_str())
                    && !matches!(receiver.kind, Kind::Object(..) | Kind::Unknown(_)) =>
            {
                Value::owned(
                    receiver.ownership == Ownership::Deep && method != "map" && method != "flatMap",
                )
            }
            Kind::Member(ref receiver, ref method)
                if ["sort", "reverse", "fill", "copyWithin"].contains(&method.as_str()) =>
            {
                *receiver.clone()
            }
            Kind::Member(_, ref method)
                if matches!(method.as_str(), "split" | "matchAll" | "match") =>
            {
                Value::owned(true)
            }
            Kind::Member(_, ref method)
                if matches!(
                    method.as_str(),
                    "join"
                        | "toUpperCase"
                        | "toLowerCase"
                        | "toLocaleUpperCase"
                        | "toLocaleLowerCase"
                        | "trim"
                        | "trimStart"
                        | "trimEnd"
                        | "replace"
                        | "replaceAll"
                        | "substring"
                        | "substr"
                        | "charAt"
                        | "normalize"
                        | "padStart"
                        | "padEnd"
                        | "repeat"
                        | "toString"
                        | "toLocaleString"
                        | "toFixed"
                        | "toPrecision"
                        | "toExponential"
                        | "toISOString"
                        | "toLocaleDateString"
                        | "toLocaleTimeString"
                ) =>
            {
                Value::scalar()
            }
            Kind::Member(ref receiver, ref method)
                if matches!(method.as_str(), "at" | "get" | "find" | "findLast") =>
            {
                let mut result = self
                    .private_collection_element(receiver, depth + 1)
                    .unwrap_or_else(Value::data)
                    .with_reads(receiver);
                result.ambient = receiver.ambient.clone();
                if receiver.ownership == Ownership::Deep {
                    result.kind = Kind::Native;
                    result.ownership = Ownership::Deep;
                }
                result.source = receiver.source.clone().map(|(span, mut path)| {
                    path.push(None);
                    (span, path)
                });
                result
            }
            Kind::Member(_, ref method) if pure_method(method) => Value::data(),
            Kind::Import(ref module, ref path)
                if self.framework(module)
                    && matches!(
                        path.first().map(String::as_str),
                        Some("domMount" | "domBinding" | "composeMounts")
                    ) =>
            {
                Value::new(Kind::Compiled)
            }
            Kind::Import(ref module, ref path)
                if self.framework(module)
                    && ["collection", "component", "controllerView"]
                        .contains(&path.first().map(String::as_str).unwrap_or("")) =>
            {
                Value::new(Kind::Api(module.clone(), path.clone(), arguments.to_vec()))
            }
            Kind::Api(ref module, _, _) if !self.framework(module) => Value::data(),
            Kind::Api(_, ref path, _)
                if path.first().is_some_and(|name| name == "collection")
                    && path.last().is_some_and(|name| name == "from") =>
            {
                Value::new(Kind::Native)
            }
            Kind::Api(ref module, ref path, ref callbacks) => Value::new(Kind::Api(
                module.clone(),
                path.clone(),
                callbacks
                    .iter()
                    .cloned()
                    .chain(arguments.iter().cloned())
                    .collect(),
            )),
            Kind::Import(ref module, ref path)
                if module == "class-variance-authority" && path.as_slice() == ["cva"] =>
            {
                Value::new(Kind::Api(module.clone(), path.clone(), vec![]))
            }
            Kind::Import(ref module, ref path)
                if (module == "effect" && path.first().is_some_and(|name| name == "Schema")
                    || module == "effect/Schema")
                    && path.last().is_some_and(|name| {
                        matches!(
                            name.as_str(),
                            "decodeUnknownSync"
                                | "decodeSync"
                                | "encodeSync"
                                | "encodeUnknownSync"
                                | "is"
                        )
                    }) =>
            {
                Value::new(Kind::Api(module.clone(), path.clone(), vec![]))
            }
            // The native DOM factory returns a pure placement constructor, not an opaque value.
            Kind::Import(ref module, ref path)
                if self
                    .options
                    .import_source
                    .as_deref()
                    .is_some_and(|root| module.strip_prefix(root) == Some("/dom"))
                    && path.as_slice() == ["markup"] =>
            {
                Value::new(Kind::Compiled)
            }
            // Caching does not make the calculation pure. Follow the wrapped function
            // with the actual arguments at each render call, including through aliases.
            Kind::Import(ref module, ref path)
                if self
                    .options
                    .import_source
                    .as_deref()
                    .is_some_and(|root| module.strip_prefix(root) == Some("/advanced"))
                    && path.as_slice() == ["memoProjection"]
                    && arguments.len() == 1 =>
            {
                arguments[0].clone()
            }
            // Framework view factories return compiled views, which render safely.
            Kind::Import(ref module, ref path)
                if self.framework(module)
                    && matches!(
                        path.last().map(String::as_str),
                        Some("memoView" | "lazyView" | "errorBoundary")
                    ) =>
            {
                Value::new(Kind::Compiled)
            }
            Kind::Import(..) => Value::data(),
            Kind::Global(ref root, _)
                if [
                    "Math",
                    "Date",
                    "JSON",
                    "String",
                    "Number",
                    "Boolean",
                    "BigInt",
                    "Object",
                    "Array",
                    "RegExp",
                    "Intl",
                    "encodeURIComponent",
                    "decodeURIComponent",
                    "parseInt",
                    "parseFloat",
                    "isNaN",
                    "isFinite",
                ]
                .contains(&root.as_str()) =>
            {
                Value::data()
            }
            Kind::Member(..) => Value::data(),
            Kind::Compiled => Value::new(Kind::Compiled),
            _ => Value::unknown("the result of an opaque call"),
        };
        value.reads.extend(&callee.reads);
        for argument in arguments {
            value.reads.extend(&argument.reads);
        }
        value
    }
    fn framework(&self, module: &str) -> bool {
        module == crate::QUERY_PACKAGE
            || self.options.import_source.as_deref().is_some_and(|root| {
                module == root
                    || module
                        .strip_prefix(root)
                        .is_some_and(|rest| rest.starts_with('/'))
            })
    }
    fn check_value(&mut self, value: &Value<'a>, span: Span) {
        if self.phase != Phase::Render {
            return;
        }
        if let Kind::Unknown(reason) = &value.kind {
            self.fail(Issue::unknown(span, reason));
        }
        if let Kind::Global(root, path) = &value.kind
            && ([
                "globalThis",
                "self",
                "performance",
                "crypto",
                "navigator",
                "location",
                "window",
                "document",
                "localStorage",
                "sessionStorage",
            ]
            .contains(&root.as_str())
                || (root == "Date"
                    && !path.is_empty()
                    && !matches!(path.last().map(String::as_str), Some("UTC" | "parse"))))
        {
            self.fail(Issue::invalid(
                span,
                format!("Read {root} in a command or DOM host, then put its result in the model."),
            ));
        }
        if !value.ambient.is_empty() && self.ambient_written(&value.ambient) {
            self.fail(Issue::unknown(
                span,
                "a captured object whose properties can mutate",
            ));
        }
    }
    fn invoke(&mut self, value: Value<'a>, arguments: &[Value<'a>], span: Span, phase: Phase) {
        if self.error.is_some() {
            return;
        }
        if self.auditing_ambient {
            let opaque = match &value.kind {
                Kind::Unknown(_) | Kind::Opaque => true,
                Kind::Member(_, method) => !pure_method(method) && !mutator(method),
                _ => false,
            };
            // Calling a service or config object's method does not rewrite its fields;
            // assignments, mutators and handing the object to opaque code still count.
            if opaque
                && self.audit_root.is_some_and(|root| {
                    (value.ambient.contains(&root) && !matches!(value.kind, Kind::Member(..)))
                        || arguments
                            .iter()
                            .any(|argument| !argument.field && argument.ambient.contains(&root))
                })
            {
                self.ambient_mutated = true;
            }
        }
        match value.kind.clone() {
            Kind::Function(function)=>{
                if function.callable.asynchronous()&&phase==Phase::Event {self.fail(Issue::invalid(span,"Async work belongs in commands. Event handlers dispatch synchronously."));return;}
                // A recursive call with the same argument ownership repeats effects already being
                // checked; weaker (e.g. borrowed) arguments are analyzed again.
                let signature=arguments.iter().map(|a|(a.ownership,a.reads.is_empty())).collect::<Vec<_>>();
                let key=(function.callable.span(),phase,signature);
                if !self.checking.insert(key.clone()){return;}
                let previous=(self.phase,self.bindings.clone(),self.receiver.clone());
                self.phase=phase;self.bindings=self.arguments(&function,arguments,0);self.receiver=function.receiver.as_deref().cloned();self.scopes.push(function.callable.span());
                match function.callable {Callable::Arrow(f)=>self.visit_arrow_function_body(&f.body),Callable::Function(f)=>{if let Some(body)=&f.body{self.visit_function_body(body);}}}
                self.scopes.pop();self.phase=previous.0;self.bindings=previous.1;self.receiver=previous.2;
                self.checking.remove(&key);
            }
            Kind::Union(values)=>for value in values {self.invoke(value,arguments,span,phase);},
            Kind::Unknown(reason) if phase==Phase::Render=>self.fail(Issue::unknown(span,format!("the target of this call ({reason}). Use a stable helper and pass immutable model inputs; run effects as commands."))),
            Kind::Api(module,path,callbacks)=>{
                if path.first().is_some_and(|name|name=="collection") {
                    let mut input=Value::data();
                    if let Some(argument)=arguments.first(){input.reads.extend(&argument.reads);input.source=argument.source.clone().map(|(span,mut path)|{path.push(None);(span,path)});}
                    for callback in callbacks{if matches!(callback.kind,Kind::Function(_)){self.invoke(callback,&[input.clone()],span,phase);}}
                }
                if phase==Phase::Render&&self.framework(&module)&&!matches!(path.last().map(String::as_str),Some("collection"|"component"|"controllerView"|"from"|"view")) {self.fail(Issue::unknown(span,format!("framework method {} is a render operation",path.join("."))));}
                for argument in arguments{if matches!(argument.kind,Kind::Function(_)){self.invoke(argument.clone(),&[Value::data()],span,if matches!(path.last().map(String::as_str),Some("map"|"from")){phase}else{Phase::Host});}}
                let _=module;
            }
            Kind::Import(module,path)=>{
                let (namespace,operation)=if module=="effect" {(path.first().map(String::as_str).unwrap_or(""),path.get(1).map(String::as_str).unwrap_or(""))}else{(module.strip_prefix("effect/").unwrap_or(""),path.first().map(String::as_str).unwrap_or(""))};
                if phase==Phase::Render&&(namespace.starts_with("Mutable")||(namespace=="DateTime"&&matches!(operation,"nowUnsafe"|"isFutureUnsafe"|"isPastUnsafe"))){self.fail(Issue::invalid(span,"Read or mutate ambient Effect state in a command or DOM host, then publish immutable data in the model."));return;}
                if namespace.starts_with("Mutable")&&matches!(operation,"set"|"setAndGet"|"update"|"modify"|"remove"|"delete"|"clear"|"add")&& let Some(target)=arguments.first(){self.check_mutation(target,span,operation,phase);}
                if phase==Phase::Render&&self.framework(&module)&&matches!(path.first().map(String::as_str),Some("mount"|"makeMount"|"modelOwner"|"queryCache"|"observeQuery"|"program"|"infiniteResource")){self.fail(Issue::invalid(span,"Create owned resources and perform mounting in a command, component owner, or DOM host."));return;}
                if phase==Phase::Render&&((module=="effect"&&path.first().is_some_and(|p|p=="Effect")&&path.get(1).is_some_and(|p|p.starts_with("run")))||(module=="effect/Effect"&&path.first().is_some_and(|p|p.starts_with("run")))) {self.fail(Issue::invalid(span,"Run effects in a command or DOM host, then put results in the model."));return;}
                for (position, argument) in arguments.iter().enumerate() {
                    let callback_phase = if (module == "effect" && path.first().is_some_and(|name| name == "Effect")) || module == "effect/Effect" {
                        Some(Phase::Host)
                    } else if self.framework(&module) {
                        match (path.last().map(String::as_str), position) {
                            (Some("domMount"), 0) | (Some("domBinding"), 1) => {
                                Some(Phase::Host)
                            }
                            // Render callbacks run while rendering, with the same purity rules:
                            // `list(rows, render)`, `list(rows, key, render)`, `observe(src, render)`,
                            // and `observe(src, select, render, equals?)`.
                            (Some("list"), 1 | 2) | (Some("observe"), 1..=3) => Some(phase),
                            _ => None,
                        }
                    } else if module == "effect" || module.starts_with("effect/") { Some(phase) } else { None };
                    if let Some(callback_phase) = callback_phase && argument.callable() {
                        // List rows derive from the rows argument, so a row keeps its model provenance.
                        let mut input = Value::data();
                        if self.framework(&module) && path.last().is_some_and(|name| name == "list")
                            && let Some(rows) = arguments.first()
                        {
                            input.reads.extend(&rows.reads);
                        }
                        self.invoke(argument.clone(), &[input], span, callback_phase);
                    }
                }
            }
            Kind::Global(ref root,ref path) if root=="<dispatch>"&&path.is_empty()=>{
                if phase==Phase::Render {self.fail(Issue::invalid(span,"Views do not dispatch while rendering. Call send or patch from an event handler, a command or a DOM host; a view only reads its model."));}
            }
            Kind::Global(root,path)=>{
                let previous=self.phase;self.phase=phase;self.check_value(&value,span);self.phase=previous;
                if phase==Phase::Render&&root=="Date"&&path.is_empty(){self.fail(Issue::invalid(span,"Read Date in a command or DOM host, then put its result in the model."));}
                if phase==Phase::Render&&root=="Math"&&path.as_slice()==["random"]{self.fail(Issue::invalid(span,"Read randomness in a command, then put its result in the model."));}
                if matches!((root.as_str(),path.last().map(String::as_str)),("Object",Some("assign"|"defineProperty"|"defineProperties"|"setPrototypeOf"))|("Reflect",Some("set"|"defineProperty"|"deleteProperty"|"setPrototypeOf"))){
                    if let Some(target) = arguments.first() {
                        if phase == Phase::Render && (path.last().is_none_or(|name|name != "assign") || matches!(target.kind, Kind::Native | Kind::Array(..)) || self.callable_fields(target)) {
                            self.fail(Issue::unknown(span, "callable provenance after reconfiguring an object. Construct helper behavior during setup; render helpers may copy and mutate private data."));
                            return;
                        }
                        self.check_mutation(target, span, "operation", phase);
                    }
                }
                else if root=="Array"&&path.len()>=3&&path[0]=="prototype"&&matches!(path.last().map(String::as_str),Some("call"|"apply")){if let Some(target)=arguments.first()&& mutator(&path[1]){self.check_mutation(target,span,&path[1],phase);}}
                else if phase==Phase::Render&&!known_global(&root,&path){self.fail(Issue::unknown(span,format!("the global call {root} is pure. Import a checked helper or move it to a command.")));}
                for argument in arguments{if argument.callable(){
                    let mut input=Value::data();
                    for value in arguments{input.reads.extend(&value.reads);}
                    if root=="Array"&&path.first().is_some_and(|name|name=="from") {input.source=arguments.first().and_then(|value|value.source.clone()).map(|(span,mut path)|{path.push(None);(span,path)});}
                    self.invoke(argument.clone(),&[input],span,phase);
                }}
            }
            Kind::Member(receiver,method)=>{
                // A function read from the model is a parent-supplied callback: the parent's closure is
                // checked where it is created. Closures handed to it may run now and are checked below.
                let supplied=!value.reads.is_empty();
                // `model.actions.add(…)` calls a controller method; it is not `Set.add` on a snapshot.
                let action=receiver.source.as_ref().is_some_and(|(_,path)|matches!(path.last(),Some(Some(name)) if name=="actions"));
                // `Date.prototype.setMonth(...)` takes numeric arguments; `calendar.setMonth({ ... })` is a controller action.
                let date_setter_on_object = phase != Phase::Render
                    && date_mutator(&method)
                    && arguments.first().is_some_and(|a| matches!(a.kind, Kind::Object(..)));
                if mutator(&method)&&!action&&!date_setter_on_object{self.check_mutation(&receiver,span,&method,phase);if self.error.is_some(){return;}}
                if !(mutator(&method) || phase != Phase::Render || pure_method(&method) || supplied || receiver.native_type==Some("Intl.Segmenter")&&method=="segment"){self.fail(Issue::unknown(span,format!("the target of method {method}. Use a stable helper with immutable model inputs.")));}
                for argument in arguments{if argument.callable(){let mut input=Value::data().with_reads(&receiver);
                    if receiver.ownership==Ownership::Deep { input.kind=Kind::Native;input.ownership=Ownership::Deep; }
                    input.source=receiver.source.clone().map(|(span,mut path)|{path.push(None);(span,path)});
                    if matches!(method.as_str(), "reduce" | "reduceRight") {
                        let seed=arguments.get(1).cloned().unwrap_or_else(||input.clone());
                        let returned=self.returned(argument.clone(),&[seed.clone(),input.clone()],span,0);
                        let accumulator=self.join(vec![seed,returned]);
                        self.invoke(argument.clone(),&[accumulator,input],span,phase);
                    } else {
                        self.invoke(argument.clone(),&[input.clone(),input],span,phase);
                    }}}
            }
            Kind::Compiled=>{},
            _ if phase==Phase::Render=>self.fail(Issue::unknown(span,"this value is callable and pure")),
            _=>{},
        }
    }
    fn check_mutation(&mut self, target: &Value<'a>, span: Span, operation: &str, phase: Phase) {
        if self.auditing_ambient {
            self.ambient_mutated |= self
                .audit_root
                .is_some_and(|root| target.ambient.contains(&root));
            return;
        }
        if target.ownership != Ownership::Borrowed || matches!(target.kind, Kind::Scalar(_)) {
            return;
        }
        if phase != Phase::Render && target.render_local {
            self.fail(Issue::invalid(span,format!("Callbacks cannot call mutating method {operation} on data allocated during render: the next render allocates it again and the change is lost. Keep it in component state and update it with patch or send.")));
            return;
        }
        // Effects may update external services, but never a borrowed snapshot.
        if phase != Phase::Render && target.reads.is_empty() {
            return;
        }
        let hint = if matches!(operation, "add" | "set" | "delete" | "clear") {
            " If this is a callback prop, name it like onAdd so it is not read as a Set or Map method."
        } else {
            ""
        };
        self.fail(Issue::invalid(span,format!("Views cannot call mutating method {operation} on borrowed data. Views do not mutate snapshots; use an owned copy or a command.{hint}")));
    }
}
fn may_alias(e: &Expression<'_>) -> bool {
    match unwrap(e) {
        Expression::Identifier(_)
        | Expression::StaticMemberExpression(_)
        | Expression::ComputedMemberExpression(_)
        | Expression::ThisExpression(_) => true,
        Expression::ChainExpression(chain) => chain.expression.as_member_expression().is_some(),
        Expression::ConditionalExpression(c) => may_alias(&c.consequent) || may_alias(&c.alternate),
        Expression::LogicalExpression(l) => may_alias(&l.left) || may_alias(&l.right),
        Expression::SequenceExpression(q) => q.expressions.last().is_some_and(may_alias),
        Expression::AssignmentExpression(a) => may_alias(&a.right),
        _ => false,
    }
}
fn date_mutator(name: &str) -> bool {
    matches!(
        name,
        "setTime"
            | "setDate"
            | "setFullYear"
            | "setMonth"
            | "setHours"
            | "setMinutes"
            | "setSeconds"
            | "setMilliseconds"
    )
}
fn mutator(name: &str) -> bool {
    date_mutator(name)
        || matches!(
            name,
            "push"
                | "pop"
                | "shift"
                | "unshift"
                | "splice"
                | "sort"
                | "reverse"
                | "copyWithin"
                | "fill"
                | "set"
                | "add"
                | "delete"
                | "clear"
        )
}
fn pure_method(name: &str) -> bool {
    matches!(
        name,
        "slice"
            | "map"
            | "filter"
            | "flatMap"
            | "flat"
            | "reduce"
            | "reduceRight"
            | "find"
            | "findLast"
            | "findIndex"
            | "findLastIndex"
            | "every"
            | "some"
            | "includes"
            | "indexOf"
            | "lastIndexOf"
            | "join"
            | "concat"
            | "at"
            | "toSorted"
            | "toReversed"
            | "toSpliced"
            | "with"
            | "entries"
            | "keys"
            | "values"
            | "has"
            | "get"
            | "forEach"
            | "toString"
            | "toLocaleString"
            | "toUpperCase"
            | "toLowerCase"
            | "toLocaleUpperCase"
            | "toLocaleLowerCase"
            | "trim"
            | "trimStart"
            | "trimEnd"
            | "split"
            | "replace"
            | "replaceAll"
            | "match"
            | "matchAll"
            | "search"
            | "test"
            | "exec"
            | "startsWith"
            | "endsWith"
            | "substring"
            | "substr"
            | "charAt"
            | "charCodeAt"
            | "codePointAt"
            | "normalize"
            | "padStart"
            | "padEnd"
            | "repeat"
            | "localeCompare"
            | "toFixed"
            | "toPrecision"
            | "toExponential"
            | "getTime"
            | "getDate"
            | "getDay"
            | "getFullYear"
            | "getMonth"
            | "getHours"
            | "getMinutes"
            | "getSeconds"
            | "getMilliseconds"
            | "toISOString"
            | "toLocaleDateString"
            | "toLocaleTimeString"
            | "toDateString"
            | "toTimeString"
            | "toUTCString"
            | "toJSON"
            | "valueOf"
            | "getTimezoneOffset"
            | "getUTCFullYear"
            | "getUTCMonth"
            | "getUTCDate"
            | "getUTCDay"
            | "getUTCHours"
            | "getUTCMinutes"
            | "getUTCSeconds"
            | "getUTCMilliseconds"
            | "format"
            | "formatToParts"
            | "resolvedOptions"
            | "getAll"
    )
}
fn known_global(root: &str, path: &[String]) -> bool {
    matches!(
        root,
        "Math"
            | "JSON"
            | "String"
            | "Number"
            | "Boolean"
            | "BigInt"
            | "Symbol"
            | "Object"
            | "Array"
            | "RegExp"
            | "Intl"
            | "Error"
            | "TypeError"
            | "RangeError"
            | "SyntaxError"
            | "Uint8Array"
            | "Int8Array"
            | "Uint16Array"
            | "Int16Array"
            | "Uint32Array"
            | "Int32Array"
            | "Float32Array"
            | "Float64Array"
            | "Uint8ClampedArray"
            | "BigInt64Array"
            | "BigUint64Array"
            | "ArrayBuffer"
            | "DataView"
            | "atob"
            | "btoa"
            | "encodeURI"
            | "encodeURIComponent"
            | "decodeURI"
            | "decodeURIComponent"
            | "parseInt"
            | "parseFloat"
            | "isNaN"
            | "isFinite"
            | "structuredClone"
            | "console"
            | "<dispatch>"
    ) || (root == "Date" && matches!(path.last().map(String::as_str), Some("UTC" | "parse")))
}
fn return_expressions<'a>(callable: Callable<'a>) -> Vec<&'a Expression<'a>> {
    struct Returns<'a>(Vec<&'a Expression<'a>>);
    impl<'a> Visit<'a> for Returns<'a> {
        fn visit_return_statement(&mut self, n: &ReturnStatement<'a>) {
            let n = self.alloc(n);
            if let Some(value) = &n.argument {
                self.0.push(value);
            }
        }
        fn visit_function(&mut self, _: &Function<'a>, _: oxc::syntax::scope::ScopeFlags) {}
        fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
    }
    let mut visitor = Returns(vec![]);
    match callable {
        Callable::Arrow(f) => match &f.body {
            ArrowFunctionBody::FunctionBody(body) => visitor.visit_function_body(body),
            body => visitor.0.push(body.as_expression().unwrap()),
        },
        Callable::Function(f) => {
            if let Some(body) = &f.body {
                visitor.visit_function_body(body)
            }
        }
    }
    visitor.0
}
impl<'a> Analyzer<'a, '_> {
    fn expression_value(&mut self, e: &'a Expression<'a>) -> Value<'a> {
        self.resolve(e, &self.bindings.clone(), 0)
    }
    fn callable_fields(&mut self, value: &Value<'a>) -> bool {
        match &value.kind {
            Kind::Object(object, bindings) => {
                object.properties.iter().any(|property| match property {
                    ObjectPropertyKind::MethodProperty(_) => true,
                    ObjectPropertyKind::ObjectProperty(property) => {
                        matches!(
                            unwrap(&property.value),
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        )
                    }
                    ObjectPropertyKind::SpreadProperty(spread) => {
                        let value = self.resolve(&spread.argument, bindings, 0);
                        !matches!(value.kind, Kind::Object(..)) || self.callable_fields(&value)
                    }
                })
            }
            Kind::Array(array, bindings) => array.elements.iter().any(|element| match element {
                ArrayExpressionElement::SpreadElement(_) => true,
                _ => element
                    .as_expression()
                    .is_some_and(|expression| self.resolve(expression, bindings, 0).callable()),
            }),
            Kind::Union(values) => values.iter().any(|value| self.callable_fields(value)),
            _ => false,
        }
    }
    // Only numeric keys are disjoint from native callable names. A local counter
    // remains numeric only when every write preserves that fact.
    fn numeric_index(
        &self,
        expression: &'a Expression<'a>,
        proven: &mut HashSet<SymbolId>,
        depth: usize,
    ) -> bool {
        if depth > 40 {
            return false;
        }
        match unwrap(expression) {
            Expression::NumericLiteral(_) | Expression::BigIntLiteral(_) => true,
            Expression::UnaryExpression(n) => matches!(n.operator.as_str(), "+" | "-" | "~"),
            Expression::BinaryExpression(n) => match n.operator.as_str() {
                "-" | "*" | "/" | "%" | "**" | "<<" | ">>" | ">>>" | "&" | "|" | "^" => true,
                "+" => {
                    self.numeric_index(&n.left, proven, depth + 1)
                        && self.numeric_index(&n.right, proven, depth + 1)
                }
                _ => false,
            },
            Expression::Identifier(id) => {
                let Some(symbol) = self.index.symbol(id) else {
                    return false;
                };
                if proven.contains(&symbol) {
                    return true;
                }
                let Some(initial) = self.index.initializers.get(&symbol) else {
                    return false;
                };
                if !self.numeric_index(initial, proven, depth + 1) {
                    return false;
                }
                proven.insert(symbol);
                let result = self.index.writes.iter().filter(|span| self.index.references(**span).any(|r| r.symbol == Some(symbol) && r.is_write)).all(|span| {
                    if self.index.updates.iter().any(|n| n.argument.span()==*span && matches!(&n.argument,SimpleAssignmentTarget::AssignmentTargetIdentifier(id) if self.index.symbol(id)==Some(symbol))) {return true;}
                    self.index.assignments.iter().any(|n| n.left.span()==*span && matches!(&n.left,AssignmentTarget::AssignmentTargetIdentifier(id) if self.index.symbol(id)==Some(symbol)) && match n.operator.as_str() {
                        "=" | "+=" => self.numeric_index(&n.right, proven, depth+1),
                        "-=" | "*=" | "/=" | "%=" | "**=" | "<<=" | ">>=" | ">>>=" | "&=" | "|=" | "^=" => true,
                        _=>false,
                    })
                });
                proven.remove(&symbol);
                result
            }
            _ => false,
        }
    }
    fn property_write(
        &mut self,
        target: &Value<'a>,
        name: Option<&str>,
        numeric_index: bool,
        span: Span,
    ) {
        if self.phase != Phase::Render {
            return;
        }
        let native_method = !numeric_index
            && matches!(target.kind, Kind::Native | Kind::Array(..))
            && name.is_none_or(|name| pure_method(name) || mutator(name));
        let callable = match name {
            Some(name) => self.member(target.clone(), name, 0).callable(),
            None => self.callable_fields(target),
        };
        if native_method || callable {
            self.fail(Issue::unknown(span, "callable provenance after a property write. Construct helpers during setup; render helpers may mutate only their private data."));
        }
    }
    fn mutation_target(&mut self, target: &'a AssignmentTarget<'a>, span: Span) {
        match target {
            AssignmentTarget::AssignmentTargetIdentifier(id) => self.mutate_binding(id, span),
            AssignmentTarget::StaticMemberExpression(n) => {
                self.visit_expression(&n.object);
                let value = self.expression_value(&n.object);
                self.property_write(&value, Some(&n.property.name), false, span);
                self.check_mutation(&value, span, "assignment", self.phase);
            }
            AssignmentTarget::ComputedMemberExpression(n) => {
                self.visit_expression(&n.object);
                self.visit_expression(&n.expression);
                let value = self.expression_value(&n.object);
                let name = self.expression_value(&n.expression);
                self.property_write(
                    &value,
                    match &name.kind {
                        Kind::Scalar(name) => name.as_deref(),
                        _ => None,
                    },
                    self.numeric_index(&n.expression, &mut HashSet::new(), 0),
                    span,
                );
                self.check_mutation(&value, span, "assignment", self.phase);
            }
            // `[a[i], a[j]] = [a[j], a[i]]` and `({ x } = value)`: each target is checked alone.
            AssignmentTarget::ArrayAssignmentTarget(array) => {
                for element in array
                    .elements
                    .iter()
                    .filter_map(ArrayAssignmentTargetElement::as_assignment_target_maybe_default)
                {
                    self.maybe_default_target(element, span);
                }
                if let Some(rest) = &array.rest {
                    self.mutation_target(&rest.target, span);
                }
            }
            AssignmentTarget::ObjectAssignmentTarget(object) => {
                for property in &object.properties {
                    match property {
                        AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(property) => {
                            if let Some(init) = &property.init {
                                self.visit_expression(init);
                            }
                            self.mutate_binding(&property.binding, span);
                        }
                        AssignmentTargetProperty::AssignmentTargetPropertyProperty(property) => {
                            self.maybe_default_target(&property.binding, span);
                        }
                    }
                }
                if let Some(rest) = &object.rest {
                    self.mutation_target(&rest.target, span);
                }
            }
            _ => self.fail(Issue::unknown(
                span,
                "ownership for this assignment target; use named local bindings",
            )),
        }
    }
    fn maybe_default_target(&mut self, target: &'a AssignmentTargetMaybeDefault<'a>, span: Span) {
        match target {
            AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(target) => {
                self.visit_expression(&target.init);
                self.mutation_target(&target.binding, span);
            }
            _ => {
                if let Some(target) = target.as_assignment_target() {
                    self.mutation_target(target, span);
                }
            }
        }
    }
    fn simple_mutation_target(&mut self, target: &'a SimpleAssignmentTarget<'a>, span: Span) {
        match target {
            SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => self.mutate_binding(id, span),
            SimpleAssignmentTarget::StaticMemberExpression(n) => {
                self.visit_expression(&n.object);
                let value = self.expression_value(&n.object);
                self.check_mutation(&value, span, "assignment", self.phase);
            }
            SimpleAssignmentTarget::ComputedMemberExpression(n) => {
                self.visit_expression(&n.object);
                self.visit_expression(&n.expression);
                let value = self.expression_value(&n.object);
                self.check_mutation(&value, span, "assignment", self.phase);
            }
            _ => self.fail(Issue::unknown(
                span,
                "ownership for this assignment target; use named local bindings",
            )),
        }
    }
    fn mutate_binding(&mut self, id: &IdentifierReference<'_>, span: Span) {
        let local = self.index.symbol(id).is_some_and(|id| self.local(id));
        if !local && self.phase == Phase::Render {
            self.fail(Issue::invalid(
                span,
                "Views do not mutate state. Dispatch a message and change the model in update.",
            ));
        }
    }
    fn embedded(&mut self, value: Value<'a>, span: Span, depth: usize, phase: Phase) {
        if depth > 80 {
            self.fail(Issue::unknown(span, "the effects of nested callback data"));
            return;
        }
        match value.kind {
            Kind::Function(ref function) => {
                let jsx = match function.callable {
                    Callable::Arrow(f) => crate::analysis::contains_jsx_body(&f.body),
                    Callable::Function(f) => self
                        .index
                        .jsx
                        .iter()
                        .any(|span| f.span.contains_inclusive(*span)),
                };
                self.invoke(
                    value,
                    &[Value::data()],
                    span,
                    if jsx { Phase::Render } else { phase },
                );
            }
            Kind::Object(object, bindings) => {
                for property in &object.properties {
                    match property {
                        ObjectPropertyKind::ObjectProperty(p) => {
                            let field = self.resolve(&p.value, &bindings, 0);
                            self.embedded(field, p.span, depth + 1, phase);
                        }
                        ObjectPropertyKind::MethodProperty(p) => {
                            let field = Self::function_value(&p.value, &bindings);
                            self.embedded(field, p.span, depth + 1, phase);
                        }
                        ObjectPropertyKind::SpreadProperty(p) => {
                            let field = self.resolve(&p.argument, &bindings, 0);
                            self.embedded(field, p.span, depth + 1, phase);
                        }
                    }
                }
            }
            Kind::Array(array, bindings) => {
                for e in array
                    .elements
                    .iter()
                    .filter_map(ArrayExpressionElement::as_expression)
                {
                    let field = self.resolve(e, &bindings, 0);
                    self.embedded(field, e.span(), depth + 1, phase);
                }
            }
            _ => {}
        }
    }
    fn attribute_value(&mut self, e: &'a Expression<'a>) {
        self.visit_expression(e);
        let value = self.expression_value(e);
        if let Kind::Function(function) = &value.kind {
            let jsx = match function.callable {
                Callable::Arrow(f) => crate::analysis::contains_jsx_body(&f.body),
                Callable::Function(_) => false,
            };
            self.invoke(
                value,
                &[Value::owned(true)],
                e.span(),
                if jsx {
                    Phase::Render
                } else {
                    self.attribute_phase
                },
            );
        } else if value.callable() {
            self.invoke(value, &[Value::owned(true)], e.span(), self.attribute_phase);
        } else {
            self.embedded(value, e.span(), 0, self.attribute_phase);
        }
    }
}
impl<'a> Visit<'a> for Analyzer<'a, '_> {
    fn visit_ts_type(&mut self, _: &TSType<'a>) {}
    fn visit_expression(&mut self, e: &Expression<'a>) {
        let e = self.alloc(e);
        if self.error.is_some() {
            return;
        }
        self.steps += 1;
        if self.steps > 100_000 {
            self.fail(Issue::unknown(
                e.span(),
                "render semantics within the analysis budget",
            ));
            return;
        }
        // Creation of a closure does not execute it. Call sites and JSX/host
        // boundaries supply its phase, regardless of its spelling or location.
        if matches!(
            unwrap(e),
            Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_)
        ) {
            return;
        }
        walk::walk_expression(self, e);
        if self.error.is_none() {
            self.expression_value(e);
        }
    }
    fn visit_function(&mut self, _: &Function<'a>, _: oxc::syntax::scope::ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
    fn visit_for_of_statement(&mut self, n: &ForOfStatement<'a>) {
        let n = self.alloc(n);
        self.visit_expression(&n.right);
        let iterable = self.expression_value(&n.right);
        let mut element = Value::data().with_reads(&iterable);
        if iterable.ownership == Ownership::Deep {
            element.kind = Kind::Native;
            element.ownership = Ownership::Deep;
        }
        element.source = iterable.source.map(|(span, mut path)| {
            path.push(None);
            (span, path)
        });
        let previous = self.bindings.clone();
        if let ForStatementLeft::VariableDeclaration(declaration) = &n.left {
            let mut bindings = (*previous).clone();
            for variable in &declaration.declarations {
                self.bind(&variable.id, element.clone(), &mut bindings, 0);
            }
            self.bindings = Rc::new(bindings);
        }
        self.visit_statement(&n.body);
        self.bindings = previous;
    }
    fn visit_statement(&mut self, n: &Statement<'a>) {
        self.recover(|analyzer| walk::walk_statement(analyzer, n));
    }
    fn visit_jsx_expression_container(&mut self, n: &JSXExpressionContainer<'a>) {
        self.recover(|analyzer| walk::walk_jsx_expression_container(analyzer, n));
    }
    fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
        let id = self.alloc(id);
        if let Some(symbol) = self.index.symbol(id) {
            if self.phase == Phase::Render && !self.local(symbol) {
                let mut value = self.symbol(symbol, &self.bindings.clone(), 0);
                // Passing a captured object reads none of its properties; member reads,
                // here or in the helpers it reaches, are checked where they happen.
                value.ambient.clear();
                self.check_value(&value, id.span);
            }
        } else if id.name != "Date" {
            self.check_value(
                &Value::new(Kind::Global(id.name.to_string(), vec![])),
                id.span,
            );
        }
    }
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let call = self.alloc(call);
        if self.index.compiled_views.contains(&call.span) {
            return;
        }
        self.visit_expression(&call.callee);
        if self.error.is_some() {
            return;
        }
        let mut callee = self.expression_value(&call.callee);
        // observe(source, render) subscribes to a source; it does not read its current state.
        let observed = matches!(&callee.kind, Kind::Import(module, path)
            if self.framework(module) && path.last().is_some_and(|name| name == "observe"));
        for (position, argument) in call.arguments.iter().enumerate() {
            if observed
                && position == 0
                && let Some(expression) = argument.as_expression()
            {
                self.visit_source_reference(expression);
                continue;
            }
            match argument {
                Argument::SpreadElement(spread) => self.visit_expression(&spread.argument),
                _ => {
                    if let Some(e) = argument.as_expression() {
                        self.visit_expression(e);
                    }
                }
            }
        }
        if self.error.is_some() {
            return;
        }
        // Set/Map methods always exist, so `props.add?.()` is an optional callback prop.
        if call.optional
            && matches!(&callee.kind, Kind::Member(_, method)
                if matches!(method.as_str(), "add" | "set" | "delete" | "clear"))
        {
            let reads = std::mem::take(&mut callee.reads);
            callee = Value::unknown("an optional callback");
            callee.reads = reads;
        }
        let arguments = call
            .arguments
            .iter()
            .enumerate()
            .filter_map(|(position, argument)| {
                let e = argument.as_expression()?;
                Some(if observed && position == 0 {
                    Value::new(Kind::Opaque)
                } else {
                    self.expression_value(e)
                })
            })
            .collect::<Vec<_>>();
        self.invoke(callee, &arguments, call.span, self.phase);
    }
    fn visit_tagged_template_expression(&mut self, n: &TaggedTemplateExpression<'a>) {
        let n = self.alloc(n);
        self.visit_expression(&n.tag);
        let mut arguments = vec![Value::new(Kind::Native)];
        for expression in &n.quasi.expressions {
            self.visit_expression(expression);
            arguments.push(self.expression_value(expression));
        }
        let callee = self.expression_value(&n.tag);
        self.invoke(callee, &arguments, n.span, self.phase);
    }
    fn visit_import_expression(&mut self, n: &ImportExpression<'a>) {
        if self.phase == Phase::Render || self.phase == Phase::Event {
            self.fail(Issue::invalid(
                n.span,
                "Async work belongs in commands or DOM hosts.",
            ));
        } else {
            walk::walk_import_expression(self, n);
        }
    }
    fn visit_new_expression(&mut self, n: &NewExpression<'a>) {
        let n = self.alloc(n);
        for argument in &n.arguments {
            if let Some(e) = argument.as_expression() {
                self.visit_expression(e);
            }
        }
        let callee = self.expression_value(&n.callee);
        if let Kind::Global(root, path) = &callee.kind {
            if root == "Date" && path.is_empty() && !n.arguments.is_empty() {
                return;
            }
            if [
                "Array",
                "Map",
                "Set",
                "RegExp",
                "URL",
                "URLSearchParams",
                "TextEncoder",
                "TextDecoder",
                "Error",
                "TypeError",
                "RangeError",
                "SyntaxError",
                "Uint8Array",
                "Int8Array",
                "Uint16Array",
                "Int16Array",
                "Uint32Array",
                "Int32Array",
                "Float32Array",
                "Float64Array",
                "Uint8ClampedArray",
                "BigInt64Array",
                "BigUint64Array",
                "ArrayBuffer",
                "DataView",
            ]
            .contains(&root.as_str())
                && path.is_empty()
            {
                return;
            }
        }
        self.invoke(callee, &[], n.span, self.phase);
    }
    fn visit_static_member_expression(&mut self, n: &StaticMemberExpression<'a>) {
        let n = self.alloc(n);
        self.visit_expression(&n.object);
        let object = self.expression_value(&n.object);
        let value = self.member(object, &n.property.name, 0);
        self.check_value(&value, n.span);
    }
    fn visit_computed_member_expression(&mut self, n: &ComputedMemberExpression<'a>) {
        let n = self.alloc(n);
        self.visit_expression(&n.object);
        self.visit_expression(&n.expression);
        let object = self.expression_value(&n.object);
        if let Some(name) = n.static_property_name().and_then(|name| name.as_str()) {
            let value = self.member(object, name, 0);
            self.check_value(&value, n.span);
        }
    }
    fn visit_assignment_expression(&mut self, n: &AssignmentExpression<'a>) {
        let n = self.alloc(n);
        self.visit_expression(&n.right);
        if self.phase == Phase::Render
            && !matches!(n.left, AssignmentTarget::AssignmentTargetIdentifier(_))
            && self.expression_value(&n.right).callable()
        {
            self.fail(Issue::unknown(n.span, "callable provenance after assigning a function. Construct helper objects during setup."));
        }
        self.mutation_target(&n.left, n.span);
    }
    fn visit_update_expression(&mut self, n: &UpdateExpression<'a>) {
        let n = self.alloc(n);
        self.simple_mutation_target(&n.argument, n.span);
    }
    fn visit_unary_expression(&mut self, n: &UnaryExpression<'a>) {
        let n = self.alloc(n);
        if n.operator.as_str() == "delete" {
            match unwrap(&n.argument) {
                Expression::StaticMemberExpression(member) => {
                    self.visit_expression(&member.object);
                    let value = self.expression_value(&member.object);
                    self.check_mutation(&value, n.span, "delete", self.phase);
                }
                Expression::ComputedMemberExpression(member) => {
                    self.visit_expression(&member.object);
                    self.visit_expression(&member.expression);
                    let value = self.expression_value(&member.object);
                    self.check_mutation(&value, n.span, "delete", self.phase);
                }
                _ => self.fail(Issue::invalid(n.span, "Views do not mutate state.")),
            }
        } else {
            walk::walk_unary_expression(self, n);
        }
    }
    fn visit_await_expression(&mut self, n: &AwaitExpression<'a>) {
        let n = self.alloc(n);
        if self.phase == Phase::Render || self.phase == Phase::Event {
            self.fail(Issue::invalid(n.span, "Async work belongs in commands."));
        } else {
            walk::walk_await_expression(self, n);
        }
    }
    fn visit_jsx_opening_element(&mut self, n: &JSXOpeningElement<'a>) {
        let previous = self.attribute_phase;
        self.attribute_phase = match &n.name {
            JSXElementName::IdentifierReference(_) | JSXElementName::MemberExpression(_) => {
                Phase::Callback
            }
            _ => Phase::Event,
        };
        walk::walk_jsx_opening_element(self, n);
        self.attribute_phase = previous;
    }
    fn visit_jsx_attribute(&mut self, n: &JSXAttribute<'a>) {
        let n = self.alloc(n);
        if let Some(JSXAttributeValue::ExpressionContainer(container)) = &n.value {
            if let Some(e) = container.expression.as_expression() {
                let is_event_prop = match &n.name {
                    JSXAttributeName::Identifier(id) => {
                        let name = id.name.as_str();
                        name.starts_with("on")
                            && name.as_bytes().get(2).is_some_and(u8::is_ascii_uppercase)
                    }
                    JSXAttributeName::NamespacedName(ns) => ns.namespace.name.as_str() == "on",
                };
                let previous = self.attribute_phase;
                if self.attribute_phase == Phase::Callback && is_event_prop {
                    self.attribute_phase = Phase::Event;
                }
                self.recover(|analyzer| analyzer.attribute_value(e));
                self.attribute_phase = previous;
            }
        } else {
            walk::walk_jsx_attribute(self, n);
        }
    }
    fn visit_jsx_spread_attribute(&mut self, n: &JSXSpreadAttribute<'a>) {
        let n = self.alloc(n);
        if let Expression::ObjectExpression(object) = unwrap(&n.argument) {
            for property in &object.properties {
                if let Some(e) = property.key().and_then(PropertyKey::as_expression) {
                    self.visit_expression(e);
                }
                match property {
                    ObjectPropertyKind::ObjectProperty(p) => self.attribute_value(&p.value),
                    ObjectPropertyKind::MethodProperty(p) => {
                        let method = Self::function_value(&p.value, &self.bindings);
                        self.invoke(method, &[Value::owned(true)], p.span, self.attribute_phase);
                    }
                    ObjectPropertyKind::SpreadProperty(p) => self.visit_expression(&p.argument),
                }
            }
        } else {
            self.visit_expression(&n.argument);
        }
    }
}
