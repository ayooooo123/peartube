use crate::{AnyElement, Context, GlobalElementId, Window};

#[derive(Debug, Eq, PartialEq, Hash, Clone)]
pub struct InspectorElementPath {
    pub global_id: GlobalElementId,
    pub source_location: &'static std::panic::Location<'static>,
}

#[derive(Debug, Eq, PartialEq, Hash, Clone)]
pub struct InspectorElementId {
    pub path: std::rc::Rc<InspectorElementPath>,
}

impl Into<InspectorElementId> for &InspectorElementId {
    fn into(self) -> InspectorElementId {
        self.clone()
    }
}

pub type InspectorRenderer =
    Box<dyn Fn(&mut Inspector, &mut Window, &mut Context<Inspector>) -> AnyElement>;

pub struct Inspector;

impl Inspector {
    pub fn active_element_id(&self) -> Option<&InspectorElementId> {
        None
    }

    pub fn start_picking(&mut self) {}

    pub fn is_picking(&self) -> bool {
        false
    }

    pub fn render_inspector_states(
        &mut self,
        _window: &mut Window,
        _cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        Vec::new()
    }
}

pub mod styled_reflection {
    pub fn methods<T>() -> Vec<crate::inspector_reflection::FunctionReflection<T>> {
        Vec::new()
    }
}

pub mod inspector_reflection {
    use std::any::Any;

    #[derive(Clone, Copy)]
    pub struct FunctionReflection<T> {
        pub name: &'static str,
        pub function: fn(Box<dyn Any>) -> Box<dyn Any>,
        pub documentation: Option<&'static str>,
        pub _type: std::marker::PhantomData<T>,
    }

    impl<T: 'static> FunctionReflection<T> {
        pub fn invoke(&self, value: T) -> T {
            let boxed = Box::new(value) as Box<dyn Any>;
            let result = (self.function)(boxed);
            *result
                .downcast::<T>()
                .expect("Type mismatch in reflection invoke")
        }
    }
}
